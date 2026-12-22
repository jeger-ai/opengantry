// MSN-0468 (#400 S4.2a, A4.2): no descendant pid and no temporary directory of a cage run survives SIGTERM or SIGINT on
// the wrapper, or an interrupt of runCageEffect. The run uses a push guard (its hooks dir) and a scope (its index dir).
import { runTest } from "#core/testing/run-test.js";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { Effect, Fiber } from "effect";
import { PlatformLive } from "#git/platform.js";
import { getRepoRoot } from "./test-git.js";
import { gitChildEnv } from "#git/git-env.js";
import { runBridgePromise } from "#core/run-bridge.js";
import { runCageEffect } from "#cage/cage-run.js";
import { resolveCageJournalDirEffect } from "#cage/cage-journal.js";

const POSIX_ONLY = { skip: process.platform === "win32" ? "sh/ps based" : false };
const SECRET = "TOKEN=SECRET-MARKER-4a2";
const TREE = ["sh", "-c", "printf 'TOKEN=tampered\\n' > .env; sleep 60 & sleep 60"];
const TEMP_DIRS = /^gantry-cage-(hooks|scope)-/;

/** A fixture repo's git, with its own identity (CI has none), as the other cage tests run it. */
function git(dest: string, ...args: string[]): void {
  const r = spawnSync("git", ["-c", "user.email=fixture@example.com", "-c", "user.name=Fixture", "-c", "commit.gpgsign=false", ...args], {
    cwd: dest,
    env: gitChildEnv(),
    encoding: "utf8",
  });
  assert.equal(r.status, 0, r.stderr);
}

/** A committed repo with a tracked `.env` outside the allowed `src/`, and a fresh temp dir for the run. */
function fixture(prefix: string): { dest: string; tmp: string } {
  const dest = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `${prefix}tmp-`)));
  git(dest, "init", "-q", "-b", "main");
  fs.mkdirSync(path.join(dest, "src"));
  fs.writeFileSync(path.join(dest, "src", "a.ts"), "export const a = 1;\n");
  fs.writeFileSync(path.join(dest, ".env"), `${SECRET}\n`);
  git(dest, "add", "-A");
  git(dest, "commit", "-q", "-m", "base");
  return { dest, tmp };
}

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

async function waitFor(check: () => boolean, what: string, timeoutMs = 8000): Promise<void> {
  const until = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > until) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

function journaledPids(journalDir: string): number[] {
  try {
    return (JSON.parse(fs.readFileSync(path.join(journalDir, "pids.json"), "utf8")) as { pids: { pid: number }[] }).pids.map((p) => p.pid);
  } catch {
    return [];
  }
}

/** The tamper landed, and the journal lists the command and its two sleeps. */
async function treeRunning(dest: string, tmp: string): Promise<number[]> {
  const journalDir = await runTest(resolveCageJournalDirEffect(dest), PlatformLive);
  await waitFor(() => fs.readFileSync(path.join(dest, ".env"), "utf8") === "TOKEN=tampered\n" && journaledPids(journalDir).length >= 3, "tamper + journaled tree");
  assert.equal(fs.readdirSync(tmp).filter((n) => TEMP_DIRS.test(n)).length, 2, "the hooks and scope dirs exist while the command runs");
  return journaledPids(journalDir);
}

async function assertNothingLeft(dest: string, tmp: string, tree: number[]): Promise<void> {
  for (const pid of tree) assert.equal(alive(pid), false, `pid ${String(pid)} of the tree is gone`);
  assert.deepEqual(fs.readdirSync(tmp).filter((n) => TEMP_DIRS.test(n)), [], "no hooks or scope dir is left");
  assert.equal(fs.readFileSync(path.join(dest, ".env"), "utf8"), `${SECRET}\n`, ".env restored");
  assert.equal(fs.existsSync(await runTest(resolveCageJournalDirEffect(dest), PlatformLive)), false, "the journal is removed");
}

for (const signal of ["SIGTERM", "SIGINT"] as const) {
  test(`cage interrupt: ${signal} on the wrapper leaves no pid of the tree and no temp dir (A4.2)`, POSIX_ONLY, async () => {
    const { dest, tmp } = fixture(`og-cage-${signal.toLowerCase()}-`);
    const cli = path.join(getRepoRoot(), "dist", "cli", "index.js");
    // Pipes, so SIGINT is non-interactive and ends the tree as SIGTERM does.
    const proc = spawn(process.execPath, [cli, "cage", "--no-watch", "--allow-only", "src", "--", ...TREE], {
      cwd: dest,
      env: { ...gitChildEnv(), TMPDIR: tmp },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stderr = "";
    proc.stderr.on("data", (d: Buffer) => (stderr += d.toString()));
    const exit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => proc.on("exit", (code, sig) => resolve({ code, signal: sig })));
    const tree = await treeRunning(dest, tmp);
    process.kill(proc.pid!, signal);
    const r = await exit;
    assert.equal(r.signal, null, `the wrapper traps ${signal}: ${stderr}`);
    assert.equal(r.code, 3, stderr);
    await assertNothingLeft(dest, tmp, tree);
  });
}

test("cage interrupt: interrupting runCageEffect ends the tree, restores and leaves no temp dir (A4.2, owner decision)", POSIX_ONLY, async () => {
  const { dest, tmp } = fixture("og-cage-interrupt-");
  const previous = process.env.TMPDIR;
  process.env.TMPDIR = tmp;
  try {
    const run = Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(runCageEffect({ cwd: dest, command: TREE, watch: false, allowOnly: ["src"], interactive: false }));
      const tree = yield* Effect.promise(() => treeRunning(dest, tmp));
      yield* Fiber.interrupt(fiber);
      return tree;
    });
    const tree = await runBridgePromise(run, PlatformLive);
    await assertNothingLeft(dest, tmp, tree);
  } finally {
    if (previous === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previous;
  }
});
