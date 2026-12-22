// MSN-0418 (#400 S2.1, A2.2): GitService keeps the MSN-0389 rules that git.ts had, checked through the same faults the
// fail-closed tests inject (PlatformSyncWith over a wrapped spawnSync): a cut read is broken, never a short listing;
// a failed read that must succeed is GitFailed with its code; the bridges turn both back into today's results.
import assert from "node:assert/strict";
import { spawnSync, type SpawnSyncOptions } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, afterEach, test } from "node:test";
import { Cause, Effect, Exit } from "effect";
import { setBridgePlatformForTests } from "../src/bridge-platform.js";
import { gitBlobAt, gitOutput, gitRun } from "../src/git.js";
import { GitService } from "../src/services.js";
import { PlatformSyncWith } from "../src/testing/platform-test.js";

const tmp = realpathSync(mkdtempSync(path.join(os.tmpdir(), "gantry-git-service-")));
after(() => rmSync(tmp, { recursive: true, force: true }));
afterEach(() => setBridgePlatformForTests(null));

const repo = path.join(tmp, "repo");
const git = (...args: string[]) => spawnSync("git", ["-c", "user.email=t@example.invalid", "-c", "user.name=t", "-c", "commit.gpgsign=false", "-C", repo, ...args], { encoding: "utf8" });
spawnSync("git", ["init", "-q", repo]);
for (let i = 0; i < 20; i++) writeFileSync(path.join(repo, `f${String(i)}.txt`), "x\n");
git("add", "-A");
git("commit", "-q", "-m", "init");

/** Real spawnSync, except that `ls-files` and `ls-tree` report status 0 with stdout cut and ENOBUFS (the MSN-0389 race). */
const cutLsFiles = PlatformSyncWith((command: string, args: string[], options: SpawnSyncOptions) => {
  const r = spawnSync(command, args, options);
  if (!args.includes("ls-files") && !args.includes("ls-tree")) return r;
  const error = Object.assign(new Error(`spawnSync ${command} ENOBUFS`), { code: "ENOBUFS" });
  return { ...r, stdout: Buffer.from(r.stdout).subarray(0, 12), status: 0, signal: null, error };
});
const exitOf = <A, E>(effect: Effect.Effect<A, E, GitService>) =>
  // eslint-disable-next-line no-restricted-syntax -- refusal-ok: the test asserts on the whole exit
  Effect.runSyncExit(Effect.provide(effect, cutLsFiles));
const failure = (exit: Exit.Exit<unknown, unknown>) => (Exit.isFailure(exit) ? Cause.findErrorOption(exit.cause) : null);

test("GitService: a read cut by ENOBUFS with status 0 is GitBroken, never a short listing", () => {
  const e = failure(exitOf(Effect.flatMap(Effect.service(GitService), (g) => g.run(repo, ["ls-files", "--cached"]))));
  assert.ok(e?._tag === "Some" && (e.value as { _tag: string })._tag === "GitBroken");
  assert.match((e.value as { message: string }).message, /ENOBUFS/);
});

test("GitService.output: the cut read is a failure with the caller's code; blobAt's listing likewise", () => {
  const out = failure(exitOf(Effect.flatMap(Effect.service(GitService), (g) => g.output(repo, ["ls-files"], { code: "GXT_VERIFY_GIT_FAILED" }))));
  assert.ok(out?._tag === "Some" && ["GitBroken", "GitFailed"].includes((out.value as { _tag: string })._tag));
  const unrelated = exitOf(Effect.flatMap(Effect.service(GitService), (g) => g.output(repo, ["rev-parse", "HEAD"])));
  assert.ok(Exit.isSuccess(unrelated) && /^[0-9a-f]{40}\n$/.test(unrelated.value));
});

test("the bridges: gitRun, gitOutput and gitBlobAt answer the cut read as 4.x did", () => {
  setBridgePlatformForTests(cutLsFiles);
  const r = gitRun(repo, ["ls-files", "--cached"]);
  assert.deepEqual([r.ok, r.stdout, r.status], [false, "", null]);
  assert.match(r.stderr, /ENOBUFS/);
  assert.throws(() => gitOutput(repo, ["ls-files"], { code: "GXT_VERIFY_GIT_FAILED" }), (e: unknown) => (e as { gxtCode?: string }).gxtCode === "GXT_VERIFY_GIT_FAILED" && (e as { exitCode?: number }).exitCode === 2 && /git ls-files failed: spawnSync git ENOBUFS/.test((e as Error).message));
  assert.throws(() => gitOutput(repo, ["ls-files"]), (e: unknown) => e instanceof Error && !("code" in e) && /failed: spawnSync git ENOBUFS/.test(e.message));
  const blob = gitBlobAt(repo, "HEAD", "f1.txt");
  assert.equal(blob.ok, false, "a cut ls-tree listing is never 'absent'");
  setBridgePlatformForTests(null);
  assert.deepEqual(gitBlobAt(repo, "HEAD", "f1.txt"), { ok: true, text: "x\n" });
});
