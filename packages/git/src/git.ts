// MSN-0418 (#400 S2.1): the 4.x git helpers, now bridges over GitService (packages/git/src/git-service.ts) and the
// bridge platform (PlatformSyncLive unless a test swaps it). Their results and errors are today's, so no caller
// changes; each goes away with the slice that ports its last caller.
import { Effect } from "effect";
import { CLI_NAME } from "#core/constants.js";
import { runBridgeSync } from "#core/run-bridge.js";
import type { GxtErrorCode } from "#core/error-codes.js";
import { refusal } from "#core/refusal.js";
import { bridgePlatform } from "./bridge-platform.js";
import { GitBroken, GitFailed, GitService, NotARepository } from "./services.js";

export { GIT_REPO_LOCATION_ENV, gitChildEnv, withoutGitRepoEnv } from "./git-env.js";

export interface GitRunOptions {
  maxBuffer?: number;
  input?: string;
  env?: NodeJS.ProcessEnv;
  /** `GIT_INDEX_FILE` for this run only (set after the repository-location variables are removed). */
  indexFile?: string;
}

const git = <A, E>(f: (g: GitService["Service"]) => Effect.Effect<A, E>): A => runBridgeSync(Effect.flatMap(Effect.service(GitService), f), bridgePlatform());

export function getRepoRoot(cwd = process.cwd()): string {
  try {
    return git((g) => g.repoRoot(cwd));
  } catch (e) {
    if (e instanceof NotARepository) throw new Error(e.message, { cause: e });
    throw e;
  }
}

export interface GitRunResult {
  ok: boolean;
  stdout: string;
  stderr: string;
  status: number | null;
}

const DEFAULT_MAX_BUFFER = 32 * 1024 * 1024;

/**
 * Run git in repository root (`git -C root ...args`) and keep stdout as bytes. A run is ok only when git exited 0
 * on its own and spawnSync reports no error (MSN-0389): when git exits before Node notices the output overflowed
 * `maxBuffer`, spawnSync reports status 0 with stdout cut short and only `error` (ENOBUFS) shows it. A run with an
 * error or a signal returns no stdout and status null, so no caller can read a partial listing as the whole.
 */
export function gitRunBytes(repoRoot: string, args: string[], opts: GitRunOptions = {}): { ok: boolean; stdout: Buffer; stderr: string; status: number | null } {
  try {
    const r = git((g) => g.runBytes(repoRoot, args, opts));
    return { ok: r.ok, stdout: Buffer.from(r.stdout.buffer, r.stdout.byteOffset, r.stdout.byteLength), stderr: r.stderr, status: r.status };
  } catch (e) {
    if (e instanceof GitBroken) return { ok: false, stdout: Buffer.alloc(0), stderr: e.message, status: null };
    throw e;
  }
}

/** Run git in repository root (`git -C root ...args`); see {@link gitRunBytes}. Third arg is maxBuffer or options. */
export function gitRun(repoRoot: string, args: string[], maxBufferOrOpts: number | GitRunOptions = DEFAULT_MAX_BUFFER): GitRunResult {
  const r = gitRunBytes(repoRoot, args, typeof maxBufferOrOpts === "number" ? { maxBuffer: maxBufferOrOpts } : maxBufferOrOpts);
  return { ...r, stdout: r.stdout.toString("utf8") };
}

/**
 * stdout of a git read that must succeed: a failed or cut-short read throws instead of reading as empty (MSN-0389),
 * as the refusal of `code` when one is given.
 */
export function gitOutput(repoRoot: string, args: string[], opts: { maxBuffer?: number; code?: GxtErrorCode } = {}): string {
  try {
    return git((g) => g.output(repoRoot, args, opts));
  } catch (e) {
    if (e instanceof GitFailed) throw opts.code ? refusal(opts.code, e.message, { exitCode: 2 }) : new Error(e.message);
    if (e instanceof GitBroken) {
      // As a failed read: the broken reason stands where git's first stderr line would.
      const message = `${CLI_NAME}: git ${args.join(" ")} failed: ${e.message.trim().split("\n")[0] || "exit null"}`;
      throw opts.code ? refusal(opts.code, message, { exitCode: 2 }) : new Error(message);
    }
    throw e;
  }
}

/**
 * A file at a commit: its text, `text: null` only when git lists nothing at that path, and `ok: false` when the
 * listing or the read fails or the path is not a file. A failed read is never "absent" (MSN-0389).
 */
export function gitBlobAt(repoRoot: string, rev: string, rel: string, maxBuffer = DEFAULT_MAX_BUFFER): { ok: true; text: string | null } | { ok: false; stderr: string } {
  try {
    return { ok: true, text: git((g) => g.blobAt(repoRoot, rev, rel, maxBuffer)) };
  } catch (e) {
    if (e instanceof GitFailed || e instanceof GitBroken) return { ok: false, stderr: e.message.trim() || "git ls-tree failed" };
    throw e;
  }
}

export function gitRunOk(
  repoRoot: string,
  args: string[],
  maxBuffer = DEFAULT_MAX_BUFFER,
): { ok: boolean; stdout: string } {
  const r = gitRun(repoRoot, args, maxBuffer);
  return { ok: r.ok, stdout: r.stdout };
}

export function gitRevParse(repoRoot: string, ref: string): string | null {
  const r = gitRunOk(repoRoot, ["rev-parse", "--verify", `${ref}^{commit}`]);
  return r.ok && r.stdout.trim() ? r.stdout.trim() : null;
}

export function gitHead(repoRoot: string): string | null {
  const r = gitRunOk(repoRoot, ["rev-parse", "HEAD"]);
  return r.ok && r.stdout.trim() ? r.stdout.trim() : null;
}

export function gitLogSubjects(repoRoot: string, grep: string, limit: number): string[] {
  const r = gitRunOk(repoRoot, ["log", `--grep=${grep}`, `-${limit}`, "--format=%s"]);
  if (!r.ok || !r.stdout.trim()) return [];
  return r.stdout.split("\n").filter(Boolean);
}

export function gitConfigGet(repoRoot: string, key: string): string | null {
  const r = gitRunOk(repoRoot, ["config", "--get", key]);
  if (!r.ok || !r.stdout.trim()) return null;
  return r.stdout.trim();
}

export function gitConfigSet(repoRoot: string, key: string, value: string): boolean {
  return gitRunOk(repoRoot, ["config", key, value]).ok;
}

export type GitDiffSinceCommitResult =
  | { ok: true; paths: string[] }
  | { ok: false; stderr: string };

/** Paths under tmvcRoots that differ between ref and the working tree; empty paths = fresh. */
export function gitDiffNameOnlySinceCommit(
  repoRoot: string,
  commit: string,
  tmvcRoots: readonly string[],
): GitDiffSinceCommitResult {
  const roots = tmvcRoots.map((r) => r.trim()).filter((r) => r.length > 0);
  if (roots.length === 0) return { ok: true, paths: [] };

  const r = gitRun(repoRoot, ["diff", "--name-only", commit, "--", ...roots]);
  if (!r.ok) return { ok: false, stderr: r.stderr.trim() || "git diff failed" };
  const paths = r.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  return { ok: true, paths };
}
