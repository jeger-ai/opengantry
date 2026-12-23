import path from "node:path";
import { Effect } from "effect";
import { type FsError, FsService, GitService } from "#git/services.js";

/** Hook reads and config writes (MSN-0460). */
type Git<A> = Effect.Effect<A, never, GitService>;

/** git's run as gitRunOk read it: a run that did not reach an exit is a failed one. */
function gitOk(repoRoot: string, args: string[]): Git<{ ok: boolean; stdout: string }> {
  return Effect.flatMap(Effect.service(GitService), (git) =>
    // eslint-disable-next-line no-restricted-syntax -- refusal-ok: a broken git run reads as a failed one, as gitRunOk did
    Effect.orElseSucceed(Effect.map(git.run(repoRoot, args), (r) => ({ ok: r.ok, stdout: r.stdout })), () => ({ ok: false, stdout: "" })),
  );
}

const trimmedOrNull = (r: { ok: boolean; stdout: string }): string | null => (r.ok && r.stdout.trim() ? r.stdout.trim() : null);
const configGet = (repoRoot: string, key: string): Git<string | null> => Effect.map(gitOk(repoRoot, ["config", "--get", key]), trimmedOrNull);
const configSet = (repoRoot: string, key: string, value: string): Git<boolean> => Effect.map(gitOk(repoRoot, ["config", key, value]), (r) => r.ok);

/** Local git config that makes `.githooks/pre-commit` pass `--strict`. */
export const TMVC_GUARD_STRICT_KEY = "gantry.tmvcGuardStrict";

/** Tracked hooks directory `gantry init` installs and `core.hooksPath` must name. */
const TRACKED_HOOKS_PATH = ".githooks";

const PRE_COMMIT_REL = `${TRACKED_HOOKS_PATH}/pre-commit`;

interface HooksStatus {
  strictArmed: boolean;
  hooksPath: string | null;
  preCommitPresent: boolean;
}

type HooksInstallResult =
  | { ok: true; alreadyInstalled: boolean; hooksPath: string }
  | { ok: false; message: string };

function localConfig(repoRoot: string, key: string): Git<string | null> {
  return Effect.map(gitOk(repoRoot, ["config", "--local", "--get", key]), trimmedOrNull);
}

const preCommitPresent = (repoRoot: string): Effect.Effect<boolean, FsError, FsService> =>
  Effect.flatMap(Effect.service(FsService), (fsys) => Effect.map(fsys.stat(path.join(repoRoot, PRE_COMMIT_REL), { follow: true }), (k) => k !== null));

export function readHooksStatus(repoRoot: string): Effect.Effect<HooksStatus, FsError, GitService | FsService> {
  return Effect.gen(function* () {
    return {
      strictArmed: (yield* localConfig(repoRoot, TMVC_GUARD_STRICT_KEY)) === "true",
      hooksPath: yield* configGet(repoRoot, "core.hooksPath"),
      preCommitPresent: yield* preCommitPresent(repoRoot),
    };
  });
}

/**
 * Arm strict staged-TMVC enforcement on the tracked pre-commit hook.
 * Does not rewrite the hook file. Refuses when Git would run a different hooks path.
 */
export function installTmvcStrictHook(repoRoot: string): Effect.Effect<HooksInstallResult, FsError, GitService | FsService> {
  return Effect.gen(function* () {
    if (!(yield* preCommitPresent(repoRoot))) return { ok: false, message: "hooks install: missing .githooks/pre-commit — run gantry init" };
    const hooksPath = yield* configGet(repoRoot, "core.hooksPath");
    if (hooksPath !== null && hooksPath !== TRACKED_HOOKS_PATH) {
      return { ok: false, message: `hooks install: core.hooksPath=${hooksPath} (expected ${TRACKED_HOOKS_PATH}). Strict mode was not armed.` };
    }
    if (hooksPath === null && !(yield* configSet(repoRoot, "core.hooksPath", TRACKED_HOOKS_PATH))) {
      return { ok: false, message: "hooks install: failed to set core.hooksPath=.githooks" };
    }
    const alreadyInstalled = (yield* localConfig(repoRoot, TMVC_GUARD_STRICT_KEY)) === "true";
    if (!alreadyInstalled && !(yield* configSet(repoRoot, TMVC_GUARD_STRICT_KEY, "true"))) {
      return { ok: false, message: "hooks install: failed to set gantry.tmvcGuardStrict" };
    }
    return { ok: true, alreadyInstalled, hooksPath: TRACKED_HOOKS_PATH };
  });
}

/** Clear the local strict key only. `core.hooksPath` stays as the operator left it. */
export function uninstallTmvcStrictHook(repoRoot: string): Git<{ removed: boolean }> {
  return Effect.gen(function* () {
    if ((yield* localConfig(repoRoot, TMVC_GUARD_STRICT_KEY)) === null) return { removed: false };
    return { removed: (yield* gitOk(repoRoot, ["config", "--local", "--unset", TMVC_GUARD_STRICT_KEY])).ok };
  });
}

// ---- pre-push ref lines (ADR-0052 A8: `gantry hook pre-push` reads what git passes on stdin) ----

/** Git's placeholder for "no object" in pre-push ref lines. */
export const ZERO_SHA = "0".repeat(40);

interface PrePushRefLine {
  localRef: string;
  localSha: string;
  remoteRef: string;
  remoteSha: string;
}

/** Parse `<local ref> <local sha> <remote ref> <remote sha>` lines; blank or malformed lines are skipped. */
export function parsePrePushRefLines(text: string): PrePushRefLine[] {
  const out: PrePushRefLine[] = [];
  for (const raw of text.split("\n")) {
    const parts = raw.trim().split(/\s+/);
    if (parts.length !== 4) continue;
    const [localRef, localSha, remoteRef, remoteSha] = parts as [string, string, string, string];
    if (!/^[0-9a-f]{40}$/i.test(localSha) || !/^[0-9a-f]{40}$/i.test(remoteSha)) continue;
    out.push({ localRef, localSha, remoteRef, remoteSha });
  }
  return out;
}

export interface PushRange {
  base: string;
  head: string;
}

/** Of `bases`, the one with the fewest commits to `head` (ties to the earlier); bases that do not resolve are skipped. */
function closestBase(repoRoot: string, head: string, bases: readonly string[]): Git<string | null> {
  return Effect.gen(function* () {
    let best: { base: string; n: number } | null = null;
    for (const base of bases) {
      const r = yield* gitOk(repoRoot, ["rev-list", "--count", `${base}..${head}`]);
      if (!r.ok) continue;
      const n = Number(r.stdout.trim());
      if (!best || n < best.n) best = { base, n };
    }
    return best?.base ?? null;
  });
}

/** Merge-bases with the upstream, `<remote>/HEAD|main|master`, then local main, master (a stale local main loses). */
function remoteMergeBases(repoRoot: string, head: string, remote: string): Git<string[]> {
  const refs = ["@{upstream}", ...["HEAD", "main", "master"].map((b) => `refs/remotes/${remote}/${b}`), "main", "master"];
  return Effect.map(Effect.forEach(refs, (o) => gitOk(repoRoot, ["merge-base", head, o])), (found) =>
    found.filter((r) => r.ok).map((r) => r.stdout.trim()).filter((b) => b.length > 0),
  );
}

/**
 * The paths that commits on no `<remote>/*` branch yet change against every parent (for a merge, only what it
 * resolved), or null when the remote has no tracking branch or git cannot list them. Commits already on any remote
 * branch are left out, also one pushed with --no-verify or from a clone without gantry: CI, not this hook, is the gate
 * (MSN-0432). A sync of main into release/5.0 is thus judged on its own commits. Null leaves the range as it was.
 */
export function pathsChangedByUnpushedCommits(repoRoot: string, head: string, remote: string): Git<Set<string> | null> {
  return Effect.gen(function* () {
    const tracking = yield* gitOk(repoRoot, ["for-each-ref", "--format=%(refname)", `refs/remotes/${remote}/`]);
    if (!tracking.ok || tracking.stdout.trim() === "") return null;
    const commits = yield* gitOk(repoRoot, ["rev-list", head, "--not", `--remotes=${remote}`]);
    if (!commits.ok) return null;
    const out = new Set<string>();
    for (const commit of commits.stdout.split("\n").map((l) => l.trim()).filter(Boolean)) {
      const r = yield* gitOk(repoRoot, ["diff-tree", "-r", "-c", "--root", "--name-only", "--no-commit-id", "--no-renames", commit]);
      if (!r.ok) return null;
      for (const p of r.stdout.split("\n").map((l) => l.trim()).filter(Boolean)) out.add(p);
    }
    return out;
  });
}

/** Base for a new remote ref: the newest of `remoteMergeBases`, else the parent. A manual run assumes `origin`. */
export function fallbackPushBase(repoRoot: string, head: string, remote = "origin"): Git<string | null> {
  return Effect.gen(function* () {
    const best = yield* closestBase(repoRoot, head, yield* remoteMergeBases(repoRoot, head, remote));
    if (best) return best;
    return trimmedOrNull(yield* gitOk(repoRoot, ["rev-parse", "--verify", `${head}~1^{commit}`]));
  });
}

/**
 * Ranges to evaluate for a push. A ref deletion (all-zero local sha) contributes nothing; a new remote ref (all-zero
 * remote sha) compares against `fallbackPushBase` for `remote`; an update compares `remote sha..local sha`, unless the
 * head merged the remote's main since: then the newest merge-base the remote sha lacks, so main's missions stay out.
 */
export function pushRangesFromRefLines(repoRoot: string, lines: readonly PrePushRefLine[], remote = "origin"): Git<PushRange[]> {
  return Effect.gen(function* () {
    const ranges: PushRange[] = [];
    for (const line of lines) {
      if (line.localSha === ZERO_SHA) continue;
      let base: string | null;
      if (line.remoteSha === ZERO_SHA) base = yield* fallbackPushBase(repoRoot, line.localSha, remote);
      else {
        const merged = yield* Effect.filter(yield* remoteMergeBases(repoRoot, line.localSha, remote), (m) =>
          Effect.map(gitOk(repoRoot, ["merge-base", "--is-ancestor", m, line.remoteSha]), (r) => !r.ok),
        );
        base = (yield* closestBase(repoRoot, line.localSha, merged)) ?? line.remoteSha;
      }
      if (!base || base === line.localSha) continue;
      ranges.push({ base, head: line.localSha });
    }
    return ranges;
  });
}
