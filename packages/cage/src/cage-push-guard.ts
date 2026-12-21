// MSN-0471 (#400 S4.3b): the session's hooks dir is a scoped temp dir written through FsService, and git runs through
// GitService; the sync names stay as bridges for cage check (S4.5) and the cage-guard pre-push command (phase 5).
import { Effect, type Scope } from "effect";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runBridgeSync } from "#core/run-bridge.js";
import { bridgePlatform } from "#git/bridge-platform.js";
import { FsService, GitService, type FsError } from "#git/services.js";
import { trustedCageGit } from "./cage-host-git.js";
import { classifyCagePath, serializeCagePlan, type CagePlan, type CageRuleId } from "./cage-rules.js";

/** Standard client-side git hooks; each session wrapper chains to the repo's real hook of the same name. */
const GIT_HOOK_NAMES = [
  "applypatch-msg",
  "pre-applypatch",
  "post-applypatch",
  "pre-commit",
  "pre-merge-commit",
  "prepare-commit-msg",
  "commit-msg",
  "post-commit",
  "pre-rebase",
  "post-checkout",
  "post-merge",
  "pre-push",
  "pre-auto-gc",
  "post-rewrite",
  "sendemail-validate",
  "fsmonitor-watchman",
  "post-index-change",
  "reference-transaction",
  "push-to-checkout",
] as const;

const ZERO_SHA = /^0+$/;

/** Env var the session hook reads to find the cage session log. */
export const CAGE_SESSION_LOG_ENV = "GANTRY_CAGE_SESSION_LOG";

/** The session plan, written next to the hooks so the push guard checks exactly what the session protects. */
const PLAN_FILE = "cage-plan.json";

export interface CagePushGuard {
  hooksDir: string;
  /** Env additions for the caged process tree (GIT_CONFIG_* appends, never replaces, existing entries). */
  env: NodeJS.ProcessEnv;
}

function shellQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

/** The repo's hooks dir; null outside a git work tree (or when git cannot run). */
function activeHooksDir(root: string): Effect.Effect<string | null, never, GitService> {
  const host = trustedCageGit(root);
  if (host) return Effect.succeed(host.hooksDir);
  return gitStdout(root, ["rev-parse", "--path-format=absolute", "--git-path", "hooks"]).pipe(
    Effect.map((out) => (out !== null && out.trim() ? path.resolve(out.trim()) : null)),
  );
}

/** Stdout of a git run that exited 0; null when it did not, or could not run. */
function gitStdout(root: string, args: string[]): Effect.Effect<string | null, never, GitService> {
  return Effect.flatMap(Effect.service(GitService), (g) => g.run(root, args)).pipe(
    Effect.map((r) => (r.ok ? r.stdout : null)),
    // eslint-disable-next-line no-restricted-syntax -- refusal-ok: git that cannot run is a failed run, as gitRun reported it
    Effect.catch(() => Effect.succeed(null)),
  );
}

/** The CLI entry the session pre-push hook calls: `dist/cli/index.js`, from this module at `dist/packages/cage/src/`. */
function cliEntry(): string {
  return fileURLToPath(new URL("../../../cli/index.js", import.meta.url));
}

function hookScript(name: string, realHooks: string, root: string, planFile: string): string {
  const real = shellQuote(path.join(realHooks, name));
  const guard =
    name === "pre-push"
      ? `stdin_copy="$(cat)"\nprintf '%s\\n' "$stdin_copy" | ${shellQuote(process.execPath)} ${shellQuote(cliEntry())} cage-guard pre-push --root ${shellQuote(root)} --plan ${shellQuote(planFile)} || exit 1\n`
      : "";
  const chain =
    name === "pre-push"
      ? `if [ -x ${real} ]; then printf '%s\\n' "$stdin_copy" | ${real} "$@"; exit $?; fi\n`
      : `if [ -x ${real} ]; then exec ${real} "$@"; fi\n`;
  return `#!/bin/sh\n# gantry cage session hook (temporary; removed when the cage session ends)\n${guard}${chain}exit 0\n`;
}

function gitConfigEnv(hooksDir: string): NodeJS.ProcessEnv {
  const raw = process.env.GIT_CONFIG_COUNT;
  const n = raw && /^\d+$/.test(raw) ? Number.parseInt(raw, 10) : 0;
  return {
    GIT_CONFIG_COUNT: String(n + 1),
    [`GIT_CONFIG_KEY_${String(n)}`]: "core.hooksPath",
    [`GIT_CONFIG_VALUE_${String(n)}`]: hooksDir,
  };
}

/**
 * Create a temporary hooks dir outside the repo, removed when the scope closes, and the env that points the caged
 * process tree at it. Null outside a git work tree. Nothing is written into the repository.
 */
export function createCagePushGuard(plan: CagePlan, sessionLogPath: string | null): Effect.Effect<CagePushGuard | null, FsError, GitService | FsService | Scope.Scope> {
  return Effect.gen(function* () {
    const root = plan.root;
    const realHooks = yield* activeHooksDir(root);
    if (!realHooks) return null;
    const fsys = yield* FsService;
    const hooksDir = yield* fsys.mkdtempScoped("gantry-cage-hooks-");
    const planFile = path.join(hooksDir, PLAN_FILE);
    yield* fsys.writeAtomic(planFile, serializeCagePlan(plan), { mode: 0o600 });
    for (const name of GIT_HOOK_NAMES) {
      yield* fsys.writeAtomic(path.join(hooksDir, name), hookScript(name, realHooks, root, planFile), { mode: 0o755 });
    }
    const env: NodeJS.ProcessEnv = { ...gitConfigEnv(hooksDir) };
    if (sessionLogPath) env[CAGE_SESSION_LOG_ENV] = sessionLogPath;
    return { hooksDir, env };
  });
}

/**
 * Rule for a repo-relative path in an outgoing commit, resolved exactly like the live snapshot.
 * Report-mode paths (lockfiles, report entries, `--allow-override`) never block a push.
 */
export function pushGuardRule(plan: CagePlan, rel: string): CageRuleId | null {
  const hit = classifyCagePath(plan, rel);
  return hit && hit.mode === "revert" ? hit.rule : null;
}

function outgoingRange(localSha: string, remoteSha: string): string[] {
  return ZERO_SHA.test(remoteSha) ? [localSha, "--not", "--remotes"] : [`${remoteSha}..${localSha}`];
}

export interface PushGuardViolation {
  path: string;
  rule: CageRuleId;
}

/**
 * Repo-relative paths changed by the commits a `git log` range selects; null when git fails. Shared by the
 * push guard and `gantry cage check` so both see the same paths. Renames list both sides (`--no-renames`),
 * and a merge lists the paths it changed against every parent (an edit made while resolving it), not the
 * paths it brought in from the merged branch (MSN-0267).
 */
export function changedPathsInRangeEffect(root: string, range: readonly string[]): Effect.Effect<string[] | null, never, GitService> {
  return Effect.map(gitStdout(root, ["log", "--format=", "--name-only", "-z", "--no-renames", "--cc", ...range]), (out) =>
    out === null ? null : [...new Set(out.split("\0").filter(Boolean))],
  );
}

/** Parse pre-push stdin (`<local ref> <local sha> <remote ref> <remote sha>` per line) and list protected paths. */
export function findPushViolationsEffect(plan: CagePlan, prePushStdin: string): Effect.Effect<PushGuardViolation[], never, GitService> {
  return Effect.gen(function* () {
    const hits = new Map<string, CageRuleId>();
    for (const line of prePushStdin.split(/\r?\n/)) {
      const [, localSha, , remoteSha] = line.trim().split(/\s+/);
      if (!localSha || !remoteSha || ZERO_SHA.test(localSha)) continue;
      for (const rel of (yield* changedPathsInRangeEffect(plan.root, outgoingRange(localSha, remoteSha))) ?? []) {
        const rule = pushGuardRule(plan, rel);
        if (rule) hits.set(rel, rule);
      }
    }
    return [...hits].map(([p, rule]) => ({ path: p, rule })).sort((a, b) => a.path.localeCompare(b.path));
  });
}

// The sync forms stay for cage check (S4.5) and the cage-guard pre-push command (phase 5).

export function changedPathsInRange(root: string, range: readonly string[]): string[] | null {
  return runBridgeSync(changedPathsInRangeEffect(root, range), bridgePlatform());
}

export function findPushViolations(plan: CagePlan, prePushStdin: string): PushGuardViolation[] {
  return runBridgeSync(findPushViolationsEffect(plan, prePushStdin), bridgePlatform());
}
