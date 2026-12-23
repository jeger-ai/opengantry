/**
 * Counted, not journaled (owner decision (b), 2026-11-17): socket input that never became a well-formed request
 * (malformed, oversized, timed out), connections refused over the connection cap, and requests refused once the denial
 * budget is spent are counted per time window.
 * At most one summary line per window goes to `<git dir>/opengantry/admission/input-summary.jsonl`, next to the journal,
 * so a flood costs one line a minute, not one record a message.
 *
 * The summary is an operator signal, not evidence: it is not hash-chained and not anchored in the run record (the
 * journal's receipt schema has no record for it). Its file is capped; past the cap the counts stay in memory only.
 *
 * MSN-0453 (#400 S3.4a): on Effect. The file goes through FsService (opened to append, never through a symlink), the
 * times come from Clock, and the window timer is a fiber the caller forks into its scope (`timer`) in place of
 * setInterval; a summary stays best effort and never fails.
 */
import path from "node:path";
import { Clock, Effect } from "effect";
import { FsService } from "#git/services.js";

const ADMISSION_INPUT_SUMMARY_SCHEMA = "opengantry.admission-input-summary.v1";
const SUMMARY_FILE = "input-summary.jsonl";
const DEFAULT_WINDOW_MS = 60_000;
const DEFAULT_MAX_BYTES = 1024 * 1024;

export type InputRefusalKind = "malformed" | "oversized" | "timed_out" | "denial_budget_exhausted" | "connection_limit";
const KINDS: readonly InputRefusalKind[] = ["malformed", "oversized", "timed_out", "denial_budget_exhausted", "connection_limit"];

type Counts = Record<InputRefusalKind, number>;
const zero = (): Counts => ({ malformed: 0, oversized: 0, timed_out: 0, denial_budget_exhausted: 0, connection_limit: 0 });

interface SummaryOptions {
  windowMs?: number;
  maxBytes?: number;
}

export class AdmissionInputSummary {
  private counts: Counts = zero();

  private constructor(
    readonly file: string,
    private readonly windowMs: number,
    private readonly maxBytes: number,
    private windowStart: number,
    private written: number,
  ) {}

  /** The summary next to the journal; the bytes already written count against the cap. */
  static make(journalFile: string, opts: SummaryOptions = {}): Effect.Effect<AdmissionInputSummary, never, FsService> {
    return Effect.gen(function* () {
      const file = path.join(path.dirname(journalFile), SUMMARY_FILE);
      // eslint-disable-next-line no-restricted-syntax -- refusal-ok: a summary file that cannot be read starts at zero bytes, as the caught statSync did in 4.x
      const info = yield* Effect.orElseSucceed((yield* FsService).info(file, { follow: true }), () => null);
      return new AdmissionInputSummary(file, opts.windowMs ?? DEFAULT_WINDOW_MS, opts.maxBytes ?? DEFAULT_MAX_BYTES, yield* Clock.currentTimeMillis, info?.size ?? 0);
    });
  }

  /** Flush on a timer too, so a burst followed by silence still leaves its summary; fork it into the server's scope. */
  get timer(): Effect.Effect<never, never, FsService> {
    return Effect.forever(Effect.andThen(Effect.sleep(this.windowMs), this.flush()));
  }

  note(kind: InputRefusalKind): Effect.Effect<void, never, FsService> {
    return Effect.map(this.flush(), () => {
      this.counts[kind] += 1;
    });
  }

  /** Counts of the open window. */
  get pending(): Readonly<Counts> {
    return { ...this.counts };
  }

  /** Write the closed window's line (or the open one's when `force`), if it counted anything. Never fails. */
  flush(force = false): Effect.Effect<void, never, FsService> {
    return Effect.gen({ self: this }, function* () {
      const now = yield* Clock.currentTimeMillis;
      if (!force && now - this.windowStart < this.windowMs) return;
      const counts = this.counts;
      const from = this.windowStart;
      this.counts = zero();
      this.windowStart = now;
      if (KINDS.every((k) => counts[k] === 0)) return;
      const line = `${JSON.stringify({ schema: ADMISSION_INPUT_SUMMARY_SCHEMA, from: new Date(from).toISOString(), to: new Date(now).toISOString(), counts })}\n`;
      const bytes = Buffer.from(line, "utf8");
      if (this.written + bytes.length > this.maxBytes) return;
      const fs = yield* FsService;
      const appended = Effect.scoped(Effect.flatMap(fs.openAppendScoped(this.file, { mode: 0o600 }), (h) => h.write(bytes, 0)));
      // eslint-disable-next-line no-restricted-syntax -- refusal-ok: a summary is best effort; the refusals were answered either way, as in 4.x
      const done = yield* Effect.result(appended);
      if (done._tag === "Success") this.written += bytes.length;
    });
  }
}
