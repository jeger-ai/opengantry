// MSN-0489 (#400 S5.9e): plain git for the tests: setting up a fixture, reading what a command left, finding this
// repository.
import { spawnSync } from "node:child_process";
import { gitChildEnv } from "#git/git-env.js";

/** `git -C cwd ...args` as it ended. */
export function gitRun(cwd: string, args: readonly string[], options: { input?: string } = {}): { ok: boolean; stdout: string; stderr: string } {
  const r = spawnSync("git", ["-C", cwd, ...args], { env: gitChildEnv(), encoding: "utf8", input: options.input, maxBuffer: 32 * 1024 * 1024 });
  return { ok: r.status === 0 && !r.error, stdout: r.stdout ?? "", stderr: r.error?.message ?? r.stderr };
}

/** stdout of a git command that must succeed. */
export function gitOutput(cwd: string, args: readonly string[]): string {
  const r = gitRun(cwd, args);
  if (!r.ok) throw new Error(`git ${args.join(" ")} failed: ${r.stderr.trim() || r.stdout.trim()}`);
  return r.stdout;
}

/** The git work tree `cwd` is in; throws when it is in none. */
export const getRepoRoot = (cwd: string = process.cwd()): string => gitOutput(cwd, ["rev-parse", "--show-toplevel"]).trim();
