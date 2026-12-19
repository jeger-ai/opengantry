/**
 * The admission journal on disk (ADR-0063 decision 8, owner decision Q6; issue #356 slice 3). One file under the git
 * dir, `<git dir>/opengantry/admission/journal.jsonl`, holding the hash-chained records of `#core/admission-journal.js`.
 *
 * - Every write goes through one lock file created exclusively, with an owner token and no stale takeover (the
 *   draft-token approach, MSN-0381): a crashed writer's lock stays until the operator removes it.
 * - Every append is written, fsynced and checked before it returns. A write that fails is cut back to the last good
 *   length; if that fails too, the journal is broken and refuses every later append.
 * - Growth is capped by two budgets in the one file (owner decision (b), 2026-11-17). Dispatch records (an `allow`
 *   decision and every effect record) count against `maxBytes`: a new dispatch is refused once they reach it, and the
 *   intent and outcome of a dispatch already authorized may use a reserve above it. Refusal receipts (a decision that is not `allow`)
 *   count against `denialMaxBytes`: once that is spent the broker answers new requests with a fixed refusal and journals
 *   nothing more for them, while dispatches already authorized keep their room. Records are never dropped or rotated,
 *   so the run-record anchor stays checkable.
 *
 * MSN-0453 (#400 S3.4a): on Effect over FsService, GitService and Clock. The lock is FsService.lockScoped (the same
 * exclusive file with an owner token, retried every 10 ms until the wait runs out); the append goes through
 * FsService.openAppendScoped. AdmissionJournalFileError became refusals, one GXT_ADMISSION_JOURNAL_* code per kind,
 * their messages unchanged (A3.8).
 */
import path from "node:path";
import { Clock, Effect } from "effect";
import { appendAdmissionJournal, encodeAdmissionJournalRecord, verifyAdmissionJournal, type AdmissionJournalAnchor } from "#core/admission-journal.js";
import { GXT_ERROR } from "#core/error-codes.js";
import { EXIT_CODE } from "#core/exit-codes.js";
import { type RefusalOf, refusal } from "#core/refusal.js";
import type { AdmissionJournalRecord, AdmissionReceipt } from "#core/schemas/admission-schema.js";
import { type AppendHandle, FsService, GitService } from "#git/services.js";

/** The journal, relative to the git dir (`git rev-parse --absolute-git-dir`); a linked worktree has its own. */
export const ADMISSION_JOURNAL_REL = "opengantry/admission/journal.jsonl";
/** The documented cap: no new dispatch once the journal holds this many bytes. */
const ADMISSION_JOURNAL_MAX_BYTES = 32 * 1024 * 1024;
/** Room above the cap for the intent and outcome records of dispatches already authorized. */
const ADMISSION_JOURNAL_OUTCOME_RESERVE_BYTES = 1024 * 1024;
/** The separate budget for refusal receipts: a flood of refused requests never eats the dispatch budget. */
const ADMISSION_JOURNAL_DENIAL_MAX_BYTES = 8 * 1024 * 1024;
const LOCK_WAIT_MS = 2000;

const CODES = [
  GXT_ERROR.ADMISSION_JOURNAL_INVALID,
  GXT_ERROR.ADMISSION_JOURNAL_LOCKED,
  GXT_ERROR.ADMISSION_JOURNAL_FULL,
  GXT_ERROR.ADMISSION_JOURNAL_DENIAL_FULL,
  GXT_ERROR.ADMISSION_JOURNAL_IO,
  GXT_ERROR.ADMISSION_JOURNAL_CHANGED,
  GXT_ERROR.ADMISSION_JOURNAL_BROKEN,
] as const;
type JournalCode = (typeof CODES)[number];

/** What the journal refuses with: one code per kind (TraceRefusal for integrity, GateRefusal for availability). */
export type AdmissionJournalRefusal = RefusalOf<JournalCode>;

/** Whether `e` is a journal refusal (the broker maps them to its answers). */
export function isAdmissionJournalRefusal(e: unknown): e is AdmissionJournalRefusal {
  return typeof e === "object" && e !== null && (CODES as readonly string[]).includes((e as { gxtCode?: string }).gxtCode ?? "");
}

const refuse = (code: JournalCode, message: string) => Effect.fail(refusal(code, message, { exitCode: EXIT_CODE.FAILURE }) as AdmissionJournalRefusal);

/** The errno code of a file error, as `err.code` read in 4.x. */
const errnoOf = (e: unknown): string =>
  (e as NodeJS.ErrnoException).code ?? /^(E[A-Z]+)\b/.exec((e as { message?: string }).message ?? "")?.[1] ?? (e instanceof Error ? e.message : String(e));

type Journal<A> = Effect.Effect<A, AdmissionJournalRefusal, FsService>;

/** A refusal receipt (counted against the denial budget): a decision that is not `allow`. */
const isDenialReceipt = (r: AdmissionReceipt): boolean => r.receiptKind === "decision" && r.decision !== "allow";

/** The journal path for the repository at `root`, or null outside a git repository. */
export function admissionJournalPath(root: string): Effect.Effect<string | null, never, GitService> {
  return Effect.flatMap(Effect.service(GitService), (g) => g.run(root, ["rev-parse", "--absolute-git-dir"])).pipe(
    Effect.map((r) => (r.ok && r.stdout.trim() !== "" ? path.join(r.stdout.trim(), ...ADMISSION_JOURNAL_REL.split("/")) : null)),
    // eslint-disable-next-line no-restricted-syntax -- refusal-ok: a git dir that cannot be read is no repository, as gitRunOk's failed run was in 4.x
    Effect.catchTag("GitBroken", () => Effect.succeed(null)),
  );
}

/** Take `<file>.lock` in the current scope; wait briefly for another holder, never take over a lock someone else made. */
function acquireLock(lock: string, waitMs: number): Effect.Effect<void, AdmissionJournalRefusal, FsService | import("effect").Scope.Scope> {
  return Effect.gen(function* () {
    const fs = yield* FsService;
    const deadline = (yield* Clock.currentTimeMillis) + waitMs;
    for (;;) {
      // eslint-disable-next-line no-restricted-syntax -- refusal-ok: a held lock is waited for; any other failure is the io refusal below
      const taken = yield* Effect.result(fs.lockScoped(lock));
      if (taken._tag === "Success") return;
      if (taken.failure._tag !== "Locked") return yield* refuse(GXT_ERROR.ADMISSION_JOURNAL_IO, `admission journal lock ${lock}: ${errnoOf(taken.failure)}`);
      if ((yield* Clock.currentTimeMillis) > deadline) {
        return yield* refuse(GXT_ERROR.ADMISSION_JOURNAL_LOCKED, `admission journal locked: ${lock} exists. Another gantry process holds it, or one crashed holding it; delete it only if no gantry process is running.`);
      }
      yield* Effect.sleep("10 millis");
    }
  });
}

/** Run `fn` holding `<file>.lock`; only the owner removes the lock, and a lock replaced while held is left for the operator. */
export function withAdmissionJournalLock<A, E, R>(file: string, fn: Effect.Effect<A, E, R>, waitMs = LOCK_WAIT_MS): Effect.Effect<A, E | AdmissionJournalRefusal, R | FsService> {
  return Effect.scoped(Effect.andThen(acquireLock(`${file}.lock`, waitMs), fn));
}

function readText(file: string): Journal<string | null> {
  return Effect.flatMap(Effect.service(FsService), (fs) => fs.readText(file)).pipe(
    // eslint-disable-next-line no-restricted-syntax -- refusal-ok: a missing journal is none; any other read failure is the io refusal, as in 4.x
    Effect.catchTag("NotFound", () => Effect.succeed(null)),
    // eslint-disable-next-line no-restricted-syntax -- refusal-ok: an unreadable journal is the io refusal 4.x threw
    Effect.catchTags({
      TransientIo: (e) => refuse(GXT_ERROR.ADMISSION_JOURNAL_IO, `admission journal ${file}: ${errnoOf(e)}`),
      FsFailed: (e) => refuse(GXT_ERROR.ADMISSION_JOURNAL_IO, `admission journal ${file}: ${errnoOf(e)}`),
    }),
  );
}

function parseRecords(text: string): AdmissionJournalRecord[] {
  return text === "" ? [] : text.slice(0, -1).split("\n").map((line) => JSON.parse(line) as AdmissionJournalRecord);
}

type JournalRead = { exists: false } | { exists: true; verdict: ReturnType<typeof verifyAdmissionJournal> };

/** Read and verify the journal under its lock (an append in progress is never read half-written). */
export function readAdmissionJournalFile(file: string, anchor?: AdmissionJournalAnchor): Journal<JournalRead> {
  return Effect.gen(function* () {
    // As existsSync did, a directory that cannot be checked reads as absent.
    // eslint-disable-next-line no-restricted-syntax -- refusal-ok: an unreadable parent is an absent journal, as existsSync's false was in 4.x
    const dir = yield* Effect.orElseSucceed((yield* FsService).stat(path.dirname(file), { follow: true }), () => null);
    if (dir === null) return { exists: false } as const;
    return yield* withAdmissionJournalLock(
      file,
      Effect.map(readText(file), (text): JournalRead => (text === null ? { exists: false } : { exists: true, verdict: verifyAdmissionJournal(text, anchor) })),
    );
  });
}

/** `fs.writeSync` for a buffer slice; a test seam for short writes (ENOSPC). Returns the bytes written. */
type JournalWrite = (fd: number, buf: Buffer, offset: number, length: number) => number;

interface JournalFileOptions {
  maxBytes?: number;
  reserveBytes?: number;
  denialMaxBytes?: number;
  lockWaitMs?: number;
  write?: JournalWrite;
}

/** The broker's handle on the journal: verified at open, appended to under the lock, never rewritten. */
export class AdmissionJournalFile {
  private last: AdmissionJournalRecord | null;
  private size: number;
  private count: number;
  /** Bytes of dispatch records (an `allow` decision, every effect record). */
  private dispatchBytes = 0;
  /** Bytes of refusal receipts. */
  private denialBytes = 0;
  private denialExhausted = false;
  private broken: string | null = null;
  readonly maxBytes: number;
  readonly reserveBytes: number;
  readonly denialMaxBytes: number;
  private readonly lockWaitMs: number;
  private readonly writeSeam: JournalWrite | undefined;

  private constructor(
    readonly file: string,
    records: AdmissionJournalRecord[],
    size: number,
    opts: JournalFileOptions,
  ) {
    this.last = records.at(-1) ?? null;
    this.count = records.length;
    this.size = size;
    for (const rec of records) {
      const bytes = Buffer.byteLength(encodeAdmissionJournalRecord(rec), "utf8");
      if (isDenialReceipt(rec.receipt)) this.denialBytes += bytes;
      else this.dispatchBytes += bytes;
    }
    this.maxBytes = opts.maxBytes ?? ADMISSION_JOURNAL_MAX_BYTES;
    this.reserveBytes = opts.reserveBytes ?? ADMISSION_JOURNAL_OUTCOME_RESERVE_BYTES;
    this.denialMaxBytes = opts.denialMaxBytes ?? ADMISSION_JOURNAL_DENIAL_MAX_BYTES;
    this.denialExhausted = this.denialBytes >= this.denialMaxBytes;
    this.lockWaitMs = opts.lockWaitMs ?? LOCK_WAIT_MS;
    this.writeSeam = opts.write;
  }

  /**
   * Open (or create) the journal and verify every record. A journal that does not verify is refused, never repaired:
   * the returned records are what crash recovery reads.
   */
  static open(file: string, opts: JournalFileOptions = {}): Journal<{ journal: AdmissionJournalFile; records: AdmissionJournalRecord[] }> {
    return Effect.gen(function* () {
      yield* (yield* FsService).makeDirectory(path.dirname(file), { mode: 0o700 }).pipe(
        // eslint-disable-next-line no-restricted-syntax -- refusal-ok: a journal dir that cannot be made is the io refusal (4.x threw the raw error here)
        Effect.mapError((e) => refusal(GXT_ERROR.ADMISSION_JOURNAL_IO, `admission journal ${file}: ${errnoOf(e)}`, { exitCode: EXIT_CODE.FAILURE }) as AdmissionJournalRefusal),
      );
      return yield* withAdmissionJournalLock(
        file,
        Effect.gen(function* () {
          const text = (yield* readText(file)) ?? "";
          const verdict = verifyAdmissionJournal(text);
          if (!verdict.ok) return yield* refuse(GXT_ERROR.ADMISSION_JOURNAL_INVALID, `admission journal ${file} does not verify: ${verdict.problem} at record ${verdict.index} (${verdict.detail})`);
          const records = parseRecords(text);
          return { journal: new AdmissionJournalFile(file, records, Buffer.byteLength(text, "utf8"), opts), records };
        }),
        opts.lockWaitMs ?? LOCK_WAIT_MS,
      );
    });
  }

  get anchor(): AdmissionJournalAnchor {
    return { count: this.count, headDigest: this.last?.recordDigest ?? "0".repeat(64) };
  }

  get sizeBytes(): number {
    return this.size;
  }

  get brokenReason(): string | null {
    return this.broken;
  }

  /** Whether a new dispatch may start: the journal is healthy and its dispatch records are below the cap. */
  hasRoomForNewDispatch(): boolean {
    return this.broken === null && this.dispatchBytes < this.maxBytes;
  }

  /** The denial budget is spent: new requests get a fixed refusal that is not journaled (owner decision (b)). */
  get denialBudgetExhausted(): boolean {
    return this.denialExhausted;
  }

  /** Bytes used by each budget (dispatch records, refusal receipts). */
  get budgets(): { dispatchBytes: number; denialBytes: number } {
    return { dispatchBytes: this.dispatchBytes, denialBytes: this.denialBytes };
  }

  /**
   * Append one receipt and fsync it before returning. A refusal receipt must fit the denial budget; a dispatch record
   * must fit under the dispatch cap, and the intent or outcome of an authorized dispatch (`reserve: true`) may use the
   * reserve. Fails on any failure: the caller must then not dispatch.
   */
  append(receipt: AdmissionReceipt, opts: { reserve?: boolean } = {}): Journal<AdmissionJournalRecord> {
    return Effect.gen({ self: this }, function* () {
      if (this.broken !== null) return yield* refuse(GXT_ERROR.ADMISSION_JOURNAL_BROKEN, `admission journal is broken: ${this.broken}`);
      const record = appendAdmissionJournal(this.last, receipt);
      const line = encodeAdmissionJournalRecord(record);
      const bytes = Buffer.byteLength(line, "utf8");
      const denial = isDenialReceipt(receipt);
      if (denial && this.denialBytes + bytes > this.denialMaxBytes) {
        this.denialExhausted = true;
        return yield* refuse(GXT_ERROR.ADMISSION_JOURNAL_DENIAL_FULL, `the admission journal's denial budget is spent (${this.denialBytes} of ${this.denialMaxBytes} bytes); new requests are refused unjournaled`);
      }
      const limit = opts.reserve === true ? this.maxBytes + this.reserveBytes : this.maxBytes;
      if (!denial && this.dispatchBytes + bytes > limit) return yield* refuse(GXT_ERROR.ADMISSION_JOURNAL_FULL, `admission journal is full (${this.dispatchBytes} of ${this.maxBytes} bytes); new dispatches are refused, no record is dropped`);
      yield* withAdmissionJournalLock(this.file, this.writeLine(line), this.lockWaitMs);
      this.last = record;
      this.count += 1;
      this.size += bytes;
      if (denial) this.denialBytes += bytes;
      else this.dispatchBytes += bytes;
      return record;
    });
  }

  private writeLine(line: string): Journal<void> {
    return Effect.gen({ self: this }, function* () {
      const fs = yield* FsService;
      const io = (detail: string) => refuse(GXT_ERROR.ADMISSION_JOURNAL_IO, detail);
      // As existsSync did, a file that cannot be checked counts as one to create (its directory is fsynced).
      // eslint-disable-next-line no-restricted-syntax -- refusal-ok: an unreadable target reads as not existing, as existsSync's false was in 4.x
      const created = (yield* Effect.orElseSucceed(fs.stat(this.file), () => null)) === null;
      yield* Effect.scoped(
        Effect.gen({ self: this }, function* () {
          const handle = yield* fs.openAppendScoped(this.file, { mode: 0o600 }).pipe(
            // eslint-disable-next-line no-restricted-syntax -- refusal-ok: a journal that cannot be opened is the io refusal 4.x threw
            Effect.catch((e) => io(`admission journal ${this.file}: ${errnoOf(e)}`)),
          );
          // Someone else wrote, cut or replaced the file since the last append: refuse rather than chain onto it.
          // eslint-disable-next-line no-restricted-syntax -- refusal-ok: a size that cannot be read is the io refusal
          const size = yield* handle.size.pipe(Effect.catch((e) => io(`admission journal ${this.file}: ${errnoOf(e)}`)));
          if (size !== this.size) {
            this.broken = "the journal changed outside this broker";
            return yield* refuse(GXT_ERROR.ADMISSION_JOURNAL_CHANGED, `admission journal ${this.file} changed outside this broker`);
          }
          // Every byte or nothing: a short write (ENOSPC) is never fsynced and treated as durable.
          // eslint-disable-next-line no-restricted-syntax -- refusal-ok: a failed write is cut back, then the io refusal 4.x threw
          const written = yield* Effect.result(this.writeAll(handle, Buffer.from(line, "utf8")));
          if (written._tag === "Failure") {
            yield* this.cutBack(handle);
            return yield* io(`admission journal write failed: ${written.failure}`);
          }
        }),
      );
      if (created) {
        // eslint-disable-next-line no-restricted-syntax -- refusal-ok: a directory fsync that fails is the io refusal (4.x threw the raw error)
        yield* fs.syncDirectory(path.dirname(this.file)).pipe(Effect.catch((e) => io(`admission journal ${this.file}: ${errnoOf(e)}`)));
      }
    });
  }

  /** Write every byte, then fsync; fails with the errno code (ESHORTWRITE for a write that made no progress). */
  private writeAll(handle: AppendHandle, buf: Buffer): Effect.Effect<void, string> {
    const seam = this.writeSeam;
    const writeAt = (off: number): Effect.Effect<number, string> =>
      seam
        ? Effect.try({ try: () => seam(handle.fd, buf, off, buf.length - off), catch: errnoOf })
        // eslint-disable-next-line no-restricted-syntax -- refusal-ok: the write's file error is reduced to its errno code for the io refusal
        : Effect.mapError(handle.write(buf, off), errnoOf);
    return Effect.gen(function* () {
      for (let off = 0; off < buf.length; ) {
        const n = yield* writeAt(off);
        if (!Number.isSafeInteger(n) || n <= 0) return yield* Effect.fail("ESHORTWRITE");
        off += n;
      }
      // eslint-disable-next-line no-restricted-syntax -- refusal-ok: the fsync's file error is reduced to its errno code for the io refusal
      yield* Effect.mapError(handle.sync, errnoOf);
    });
  }

  private cutBack(handle: AppendHandle): Effect.Effect<void> {
    return Effect.andThen(handle.truncate(this.size), handle.sync).pipe(
      // eslint-disable-next-line no-restricted-syntax -- refusal-ok: a failed cut-back marks the journal broken, as in 4.x; the write's own refusal follows
      Effect.catch((e) =>
        Effect.sync(() => {
          this.broken = `a failed write could not be cut back (${errnoOf(e)})`;
        }),
      ),
    );
  }
}
