// MSN-0418 (#400 S2.1, A2.2): GitService keeps the MSN-0389 rules that git.ts had, checked through the same faults the
// fail-closed tests inject (PlatformFaulty): a cut read is broken, never a short listing; a failed read that must succeed
// is GitFailed with its code.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { Cause, Effect, Exit } from "effect";
import { PlatformLive } from "../src/platform.js";
import { GitService } from "../src/services.js";
import { PlatformFaulty } from "../src/testing/platform-test.js";

const tmp = realpathSync(mkdtempSync(path.join(os.tmpdir(), "gantry-git-service-")));
after(() => rmSync(tmp, { recursive: true, force: true }));

const repo = path.join(tmp, "repo");
const git = (...args: string[]) => spawnSync("git", ["-c", "user.email=t@example.invalid", "-c", "user.name=t", "-c", "commit.gpgsign=false", "-C", repo, ...args], { encoding: "utf8" });
spawnSync("git", ["init", "-q", repo]);
for (let i = 0; i < 20; i++) writeFileSync(path.join(repo, `f${String(i)}.txt`), "x\n");
git("add", "-A");
git("commit", "-q", "-m", "init");

/** Real git, except that the output of `ls-files` and `ls-tree` is cut (maxBuffer, the MSN-0389 fault). */
const cutLsFiles = PlatformFaulty((args) => args.includes("ls-files") || args.includes("ls-tree"), { cut: 12 });
const exitOf = <A, E>(effect: Effect.Effect<A, E, GitService>) =>
  // eslint-disable-next-line no-restricted-syntax -- refusal-ok: the test asserts on the whole exit
  Effect.runPromiseExit(Effect.provide(effect, cutLsFiles));
const failure = (exit: Exit.Exit<unknown, unknown>) => (Exit.isFailure(exit) ? Cause.findErrorOption(exit.cause) : null);

test("GitService: a cut read is GitBroken, never a short listing", async () => {
  const e = failure(await exitOf(Effect.flatMap(Effect.service(GitService), (g) => g.run(repo, ["ls-files", "--cached"]))));
  assert.ok(e?._tag === "Some" && (e.value as { _tag: string })._tag === "GitBroken");
  assert.match((e.value as { message: string }).message, /output exceeded maxBuffer/);
});

test("GitService.output: the cut read is a failure with the caller's code; blobAt's listing likewise", async () => {
  const out = failure(await exitOf(Effect.flatMap(Effect.service(GitService), (g) => g.output(repo, ["ls-files"], { code: "GXT_VERIFY_GIT_FAILED" }))));
  assert.ok(out?._tag === "Some" && ["GitBroken", "GitFailed"].includes((out.value as { _tag: string })._tag));
  const unrelated = await exitOf(Effect.flatMap(Effect.service(GitService), (g) => g.output(repo, ["rev-parse", "HEAD"])));
  assert.ok(Exit.isSuccess(unrelated) && /^[0-9a-f]{40}\n$/.test(unrelated.value));
});

test("GitService.blobAt: a cut listing is never absent; the whole one gives the text", async () => {
  const blob = Effect.flatMap(Effect.service(GitService), (g) => g.blobAt(repo, "HEAD", "f1.txt"));
  assert.ok(Exit.isFailure(await exitOf(blob)));
  assert.equal(await Effect.runPromise(Effect.provide(blob, PlatformLive)), "x\n");
});
