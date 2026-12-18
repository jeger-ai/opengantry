// MSN-0446 (#400 S3.1a): the ledger ref and its commits over GitService. A failed or broken git run refuses with
// GXT_LEDGER_CHAIN_BROKEN as the thrown GantryUserError did; unported callers reach these through runBridgeSync.
import path from "node:path";
import { Effect } from "effect";
import { LEDGER_REF } from "#core/constants.js";
import { GXT_ERROR } from "#core/error-codes.js";
import { EXIT_CODE } from "#core/exit-codes.js";
import { isRefusal, type RefusalOf, refusal } from "#core/refusal.js";
import { GitService } from "#git/services.js";
import { entryHash, genesisPrevHash, type LedgerEntry } from "./ledger-entry.js";

export const LEDGER_CAS_MAX_ATTEMPTS = 8;

type Broken = RefusalOf<typeof GXT_ERROR.LEDGER_CHAIN_BROKEN>;
type BadRoot = RefusalOf<typeof GXT_ERROR.INVALID_ARGUMENT>;
interface Run { readonly ok: boolean; readonly status: number | null; readonly stdout: string; readonly stderr: string }

/** `git -C root ...args`; a run that reached no exit code is a failed run with git's error as stderr, as gitRun was. */
function gitRun(root: string, args: ReadonlyArray<string>, input?: string): Effect.Effect<Run, never, GitService> {
  return Effect.flatMap(Effect.service(GitService), (git) => git.run(root, args, input === undefined ? {} : { input })).pipe(
    Effect.map((r): Run => r),
    // eslint-disable-next-line no-restricted-syntax -- refusal-ok: GitBroken is a service failure, not a refusal; gitRun returned it as a failed run in 4.x
    Effect.catchTag("GitBroken", (e) => Effect.succeed<Run>({ ok: false, status: null, stdout: "", stderr: e.message })),
  );
}

function requireRoot(root: string): Effect.Effect<string, BadRoot> {
  return root && path.isAbsolute(root)
    ? Effect.succeed(root)
    : Effect.fail(refusal(GXT_ERROR.INVALID_ARGUMENT, "ledger helpers require an absolute repo root (never implicit cwd)", { exitCode: EXIT_CODE.USAGE }));
}

function requireGitOk(result: Run, verb: string, hint?: string): Effect.Effect<string, Broken> {
  const out = result.stdout.trim();
  if (result.ok && out) return Effect.succeed(out);
  return Effect.fail(refusal(GXT_ERROR.LEDGER_CHAIN_BROKEN, `git ${verb} failed: ${result.stderr.trim() || "no output"}`, hint === undefined ? {} : { hint }));
}

export function readLedgerTip(root: string, ref: string = LEDGER_REF): Effect.Effect<string | null, Broken | BadRoot, GitService> {
  return Effect.gen(function* () {
    const repo = yield* requireRoot(root);
    const resolveTip = gitRun(repo, ["rev-parse", "--verify", `${ref}^{commit}`]);
    const tip = yield* resolveTip;
    if (tip.ok) return yield* requireGitOk(tip, "rev-parse");
    // --exists distinguishes a missing ref (2) from a lookup error (1).
    const lookup = yield* gitRun(repo, ["show-ref", "--exists", ref]);
    if (lookup.status === 2) return null;
    // A concurrent genesis append may have created the ref between the two reads.
    return yield* requireGitOk(lookup.ok ? yield* resolveTip : tip, "rev-parse");
  });
}

export function readLedgerEntryAt(root: string, commit: string): Effect.Effect<LedgerEntry, Broken | BadRoot, GitService> {
  return Effect.gen(function* () {
    const show = yield* gitRun(yield* requireRoot(root), ["show", `${commit}:entry.json`]);
    if (!show.ok) return yield* Effect.fail(refusal(GXT_ERROR.LEDGER_CHAIN_BROKEN, `ledger commit ${commit} has no entry.json`));
    return yield* Effect.try({
      try: () => JSON.parse(show.stdout) as LedgerEntry,
      catch: () => refusal(GXT_ERROR.LEDGER_CHAIN_BROKEN, `ledger commit ${commit} has invalid entry.json`),
    });
  });
}

export function commitLedgerEntry(root: string, entry: LedgerEntry, parent: string | null, sign: boolean): Effect.Effect<string, Broken | BadRoot, GitService> {
  return Effect.gen(function* () {
    const absRoot = yield* requireRoot(root);
    const blob = yield* requireGitOk(yield* gitRun(absRoot, ["hash-object", "-w", "--stdin"], `${JSON.stringify(entry, null, 2)}\n`), "hash-object");
    const tree = yield* requireGitOk(yield* gitRun(absRoot, ["mktree"], `100644 blob ${blob}\tentry.json\n`), "mktree");
    const commitArgs = ["commit-tree", tree, "-m", `[GXT-LEDGER] ${entry.entry_kind} ${entry.msn_id}`];
    if (parent) commitArgs.push("-p", parent);
    if (sign) commitArgs.splice(1, 0, "-S");
    return yield* requireGitOk(yield* gitRun(absRoot, commitArgs), "commit-tree", sign ? "configure user.signingkey or set ledger.signature off" : undefined);
  });
}

/** Move refs/gxt/ledger from `expectedOld` (null: absent) to `newCommit`; false when another appender moved it first. */
export function casUpdateLedgerRef(root: string, newCommit: string, expectedOld: string | null): Effect.Effect<boolean, BadRoot, GitService> {
  return Effect.flatMap(requireRoot(root), (absRoot) =>
    Effect.map(gitRun(absRoot, ["update-ref", LEDGER_REF, newCommit, expectedOld ?? "0000000000000000000000000000000000000000"]), (r) => r.ok),
  );
}

export interface LedgerChainReport {
  ok: boolean;
  ref: string;
  tip: string | null;
  count: number;
  errors: string[];
  entries: LedgerEntry[];
}

export function verifyLedgerChain(root: string, ref: string = LEDGER_REF, opts?: { requireSignatures?: boolean }): Effect.Effect<LedgerChainReport, BadRoot, GitService> {
  return Effect.gen(function* () {
    const tipRead = yield* readLedgerTip(root, ref).pipe(
      Effect.map((tip) => ({ tip }) as const),
      // eslint-disable-next-line no-restricted-syntax -- refusal-ok: an unreadable tip is reported in the chain report, as in 4.x
      Effect.catchIf(
        (e): e is Broken => isRefusal(e) && e.gxtCode === GXT_ERROR.LEDGER_CHAIN_BROKEN,
        (e) => Effect.succeed({ broken: `${e.gxtCode}: cannot read the ledger tip ${ref}: ${e.message}` } as const),
      ),
    );
    if ("broken" in tipRead) return { ok: false, ref, tip: null, count: 0, errors: [tipRead.broken], entries: [] };
    const tip = tipRead.tip;
    if (!tip) return { ok: true, ref, tip: null, count: 0, errors: [], entries: [] };
    const log = yield* gitRun(root, ["rev-list", "--reverse", tip]);
    const commits = log.ok ? log.stdout.split("\n").map((s) => s.trim()).filter(Boolean) : [];
    const errors: string[] = log.ok ? [] : [`${GXT_ERROR.LEDGER_CHAIN_BROKEN}: cannot list the ledger commits from ${tip}: ${log.stderr.trim().split("\n")[0] ?? ""}`]; // not an empty, valid chain (MSN-0389)
    const entries: LedgerEntry[] = [];
    let expectedPrev = genesisPrevHash();
    for (const commit of commits) {
      // eslint-disable-next-line no-restricted-syntax -- refusal-ok: an unreadable entry is one error line in the chain report, as in 4.x
      const read = yield* Effect.result(readLedgerEntryAt(root, commit));
      if (read._tag === "Failure") {
        errors.push(read.failure.message);
        continue;
      }
      const entry = read.success;
      entries.push(entry);
      if (entry.prev_entry_hash !== expectedPrev) errors.push(`${GXT_ERROR.LEDGER_CHAIN_BROKEN}: ${commit} prev_entry_hash mismatch`);
      if (opts?.requireSignatures === true && !(yield* gitRun(root, ["verify-commit", commit])).ok) {
        errors.push(`${GXT_ERROR.LEDGER_UNSIGNED}: ${commit} failed git verify-commit`);
      }
      expectedPrev = entryHash(entry);
    }
    return { ok: errors.length === 0, ref, tip, count: entries.length, errors, entries };
  });
}
