import { Effect, type Scope } from "effect";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { FsService, GitService, type FsError } from "#git/services.js";
import { cageGit, trustedCageGit } from "./cage-host-git.js";
import { newToCommit } from "./cage-scope.js";
import { classifyKnowing, serializeCagePlan, type CagePlan, type CageRuleId } from "./cage-rules.js";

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

/** Stdout of a git run that exited 0, else null. */
const gitStdout = (root: string, args: string[]) => Effect.map(cageGit(root, args), (r) => (r.ok ? r.stdout : null));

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
    const host = trustedCageGit(root); // a trusted host asks its own copy, not the one the command can write
    const head = plan.scope?.allowNew ? yield* cageGit(root, [...(host ? [`--git-dir=${host.gitDir}`] : []), "rev-parse", "--verify", "-q", "HEAD"]) : null;
    const from = head && (head.ok || head.status === 1) ? head.stdout.trim() : undefined; // exit 1: there is no commit yet; else git failed, and nothing is new
    yield* fsys.writeAtomic(planFile, serializeCagePlan(from === undefined ? plan : { ...plan, scope: { ...plan.scope!, from } }), { mode: 0o600 });
    for (const name of GIT_HOOK_NAMES) {
      yield* fsys.writeAtomic(path.join(hooksDir, name), hookScript(name, realHooks, root, planFile), { mode: 0o755 });
    }
    const env: NodeJS.ProcessEnv = { ...gitConfigEnv(hooksDir) };
    if (sessionLogPath) env[CAGE_SESSION_LOG_ENV] = sessionLogPath;
    return { hooksDir, env };
  });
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
  return Effect.map(gitStdout(root, ["log", "--no-show-signature", "--format=", "--name-only", "-z", "--no-renames", "--cc", ...range]), (out) =>
    out === null ? null : [...new Set(out.split("\0").filter(Boolean))],
  );
}

/**
 * Paths whose content at `head` would differ from `base` after a merge although no commit of the range lists them: a
 * merge that kept its own old copy of a file `base` had changed (`git merge -s ours`) matches one parent, so `--cc`
 * says nothing. Judged from every merge base, then by git's own merge where git has it (2.38); null when git fails.
 */
export function undonePathsEffect(root: string, base: string, head: string): Effect.Effect<string[] | null, never, GitService> {
  const names = (...range: string[]) => Effect.map(gitStdout(root, ["diff", "--name-only", "-z", "--no-renames", "--no-ext-diff", ...range]), (out) => (out === null ? null : out.split("\0").filter(Boolean)));
  return Effect.gen(function* () {
    const differs = yield* names(base, head);
    // Exit 1 is git's answer "no common commit"; any other failure is no answer.
    const found = yield* cageGit(root, ["merge-base", "--all", base, head]);
    const bases = found.stdout.split("\n").filter(Boolean);
    const since = yield* Effect.forEach(bases, (b) => names(b, head));
    if (differs === null || since.includes(null) || (!found.ok && found.status !== 1)) return null;
    const merged = yield* cageGit(root, ["merge-tree", "--write-tree", "--no-messages", "--name-only", base, head]);
    const tree = /^[0-9a-f]{40,64}$/m.exec(merged.stdout)?.[0];
    const [changed, left] = [new Set(since.flatMap((s) => s ?? [])), new Set(tree === undefined ? differs : ((yield* names(base, tree)) ?? differs))];
    return differs.filter((p) => changed.has(p) && left.has(p));
  });
}

/** Parse pre-push stdin (`<local ref> <local sha> <remote ref> <remote sha>` per line) and list protected paths. */
export function findPushViolationsEffect(plan: CagePlan, prePushStdin: string): Effect.Effect<PushGuardViolation[], never, GitService> {
  return Effect.gen(function* () {
    const hits = new Map<string, CageRuleId>(); // report-mode paths (lockfiles, report entries, `--allow-override`) never block a push
    const classify = classifyKnowing(plan, plan.scope?.from === undefined ? null : yield* newToCommit(plan.root, plan.scope.from));
    for (const line of prePushStdin.split(/\r?\n/)) {
      const [, localSha, , remoteSha] = line.trim().split(/\s+/);
      if (!localSha || !remoteSha || ZERO_SHA.test(localSha)) continue;
      // A remote commit that is not here (a force push after the remote moved on) names no range: judge every unpushed commit.
      const paths = (yield* changedPathsInRangeEffect(plan.root, outgoingRange(localSha, remoteSha))) ?? (yield* changedPathsInRangeEffect(plan.root, [localSha, "--not", "--remotes"]));
      // A forced push of an older or another history brings no such commit, yet it takes the remote's version away.
      const undone = ZERO_SHA.test(remoteSha) ? null : yield* gitStdout(plan.root, ["diff", "--name-only", "-z", "--no-renames", "--no-ext-diff", remoteSha, localSha]);
      for (const rel of [...(paths ?? []), ...(undone ?? "").split("\0").filter(Boolean)]) {
        const hit = classify(rel);
        if (hit?.mode === "revert") hits.set(rel, hit.rule);
      }
    }
    return [...hits].map(([p, rule]) => ({ path: p, rule })).sort((a, b) => a.path.localeCompare(b.path));
  });
}
