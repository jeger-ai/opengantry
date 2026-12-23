// MSN-0446 (#400 S3.1a, A3.1): one append, retried while another appender wins the compare-and-swap on
// refs/gxt/ledger. The retry runs through Schedule with 4.x's bounds: 8 attempts, min(50·2ⁿ, 400) ms plus 0-24 ms of
// jitter between them. Schedule sleeps through Clock: the sync bridge layer parks the thread as 4.x did, a test uses
// TestClock.
import path from "node:path";
import { Data, Duration, Effect, Random, Schedule } from "effect";
import { GXT_ERROR } from "#core/error-codes.js";
import { type RefusalOf, refusal } from "#core/refusal.js";
import { GitService } from "#git/services.js";
import { buildLedgerEntry, entryHash, genesisPrevHash, type LedgerEntry, type LedgerEntryKind, type LedgerPayloadFor } from "./ledger-entry.js";
import { casUpdateLedgerRef, commitLedgerEntry, LEDGER_CAS_MAX_ATTEMPTS, readLedgerEntryAt, readLedgerTip } from "./ledger-chain.js";

/** Another appender moved the ref first; the attempt is retried. Never leaves this module. */
class CasLost extends Data.TaggedError("CasLost") {}

/** The delay before retry `n` (from 0), as 4.x's sleepJitter: min(50·2ⁿ, 400) ms plus 0-24 ms. */
export const ledgerCasBackoff = Schedule.recurs(LEDGER_CAS_MAX_ATTEMPTS - 1).pipe(
  Schedule.addDelay(({ output: n }) => Effect.map(Random.nextIntBetween(0, 24), (jitter) => Duration.millis(Math.min(50 * 2 ** n, 400) + jitter))),
);

type AppendRefusal = RefusalOf<typeof GXT_ERROR.LEDGER_CHAIN_BROKEN> | RefusalOf<typeof GXT_ERROR.LEDGER_CAS_EXHAUSTED> | RefusalOf<typeof GXT_ERROR.INVALID_ARGUMENT>;

/** HEAD's commit, or null (an unborn branch), as gitRevParse. */
const headCommit = (root: string): Effect.Effect<string | null, never, GitService> =>
  Effect.flatMap(Effect.service(GitService), (git) => git.run(root, ["rev-parse", "--verify", "HEAD^{commit}"])).pipe(
    Effect.map((r) => (r.ok && r.stdout.trim() ? r.stdout.trim() : null)),
    // eslint-disable-next-line no-restricted-syntax -- refusal-ok: GitBroken is a service failure, not a refusal; gitRevParse read it as no HEAD in 4.x
    Effect.catchTag("GitBroken", () => Effect.succeed(null)),
  );

export function appendLedgerEntry<K extends LedgerEntryKind>(
  root: string,
  input: {
    kind: K;
    msn_id: string;
    payload: LedgerPayloadFor<K>;
    /** Sign the ledger commit (the caller resolves `ledger.signature` and any explicit flag). */
    sign: boolean;
    issued_at?: string;
  },
): Effect.Effect<Extract<LedgerEntry, { entry_kind: K }>, AppendRefusal, GitService> {
  const abs = path.resolve(root);
  const attempt = Effect.gen(function* () {
    const tip = yield* readLedgerTip(abs);
    const prev = tip
      ? entryHash(
          yield* readLedgerEntryAt(abs, tip).pipe(
            // eslint-disable-next-line no-restricted-syntax -- refusal-ok: every failure reading the tip becomes the one GXT_LEDGER_CHAIN_BROKEN refusal 4.x threw, its message kept
            Effect.mapError((e) => refusal(GXT_ERROR.LEDGER_CHAIN_BROKEN, `ledger tip ${tip} is unreadable: ${e.message}`)),
          ),
        )
      : genesisPrevHash();
    const entry = yield* buildLedgerEntry({
      kind: input.kind,
      msn_id: input.msn_id,
      git_head: (yield* headCommit(abs)) ?? "no-head",
      payload: input.payload,
      prev_entry_hash: prev,
      issued_at: input.issued_at,
    });
    const commit = yield* commitLedgerEntry(abs, entry, tip, input.sign);
    if (!(yield* casUpdateLedgerRef(abs, commit, tip))) return yield* Effect.fail(new CasLost());
    return entry;
  });
  return attempt.pipe(
    // eslint-disable-next-line no-restricted-syntax -- refusal-ok: only CasLost is retried; every refusal fails the append at once
    Effect.retry({ schedule: ledgerCasBackoff, while: (e) => e._tag === "CasLost" }),
    // eslint-disable-next-line no-restricted-syntax -- refusal-ok: CasLost is this module's retry signal, not a refusal; exhausted, it becomes one
    Effect.catchTag("CasLost", () =>
      Effect.fail(refusal(GXT_ERROR.LEDGER_CAS_EXHAUSTED, "ledger CAS exhausted: parallel appenders could not agree on refs/gxt/ledger tip", { hint: "retry gantry ledger append" })),
    ),
  );
}
