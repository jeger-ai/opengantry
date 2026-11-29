// MSN-0416 (#400 S1.5, spec v5.3 §4): how 4.1 ends when SIGINT or SIGTERM reaches a long-running command. The 5.0 bins
// run under NodeRuntime.runMain, and these are the values they must keep:
// - gantry cage (with or without the watch) and gantry-cage stop the child and exit 143 on either signal;
// - mcp serve, hook pre-push and runtime exec (streaming or not) die by the signal itself.
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const CLI = path.join(ROOT, "dist", "cli", "index.js");
const CAGE_BIN = path.join(ROOT, "dist", "cli", "cage-bin.js");
const tmp = mkdtempSync(path.join(os.tmpdir(), "gantry-signal-exit-"));
after(() => rmSync(tmp, { recursive: true, force: true }));

const env: NodeJS.ProcessEnv = { ...process.env, GANTRY_PLANNER_EMAILS: "planner@fixture.test", NO_COLOR: "1" };
for (const k of Object.keys(env)) if (k.startsWith("GIT_") || (k.startsWith("GANTRY_") && k !== "GANTRY_PLANNER_EMAILS")) delete env[k];

const STARTED = "touch started; exec sleep 20";
type Ending = { code: number | null; signal: NodeJS.Signals | null };

let plainRepo = "";
let missionFixtures = "";
before(() => {
  plainRepo = mkdtempSync(path.join(tmp, "plain-"));
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.email=t@example.invalid", "-c", "user.name=t", "-c", "commit.gpgsign=false", ...args], { cwd: plainRepo, env, stdio: "pipe" });
  git("init", "-q");
  writeFileSync(path.join(plainRepo, "README.md"), "signal probe\n");
  git("add", ".");
  git("commit", "-q", "-m", "init");
  // The conformance fixtures give runtime exec a stamped mission (mission-pass).
  missionFixtures = path.join(tmp, "fixtures");
  const built = spawnSync(process.execPath, [path.join(ROOT, "test", "conformance", "build-fixtures.mjs"), missionFixtures, CLI], { env, encoding: "utf8" });
  assert.equal(built.status, 0, built.stderr);
});

/** Run `argv` in a fresh copy of `repo`, send `signal` once it has started, and report how it ended. */
async function endingOf(repo: string, argv: string[], signal: NodeJS.Signals, waitsForStart: boolean): Promise<Ending> {
  const dir = mkdtempSync(path.join(tmp, "run-"));
  cpSync(repo, dir, { recursive: true });
  // Its own process group, so whatever 4.1 leaves running (runtime exec dies without its child) is killed afterwards.
  const child = spawn(process.execPath, argv, { cwd: dir, env, stdio: ["pipe", "ignore", "ignore"], detached: true });
  const ended = new Promise<Ending>((resolve) => child.on("exit", (code, sig) => resolve({ code, signal: sig })));
  let timer: NodeJS.Timeout | undefined;
  try {
    const deadline = Date.now() + 15_000;
    if (waitsForStart) {
      while (!existsSync(path.join(dir, "started")) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
      // Otherwise the signal would end a command that never reached its child, which proves nothing.
      assert.ok(existsSync(path.join(dir, "started")), `${argv.slice(1, 3).join(" ")} did not start its child within 15 s`);
    }
    await new Promise((r) => setTimeout(r, waitsForStart ? 200 : 1500));
    child.kill(signal);
    // Bounded, so the finally below always runs and kills the group.
    const stuck = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${argv.slice(1, 3).join(" ")} did not exit within 15 s of ${signal}`)), 15_000);
    });
    return await Promise.race([ended, stuck]);
  } finally {
    clearTimeout(timer);
    try {
      process.kill(-(child.pid ?? 0), "SIGKILL");
    } catch {
      // The group is already gone.
    }
  }
}

const MISSION = ".gitagent/missions/m-MSN-0101.yaml";
const CASES: ReadonlyArray<{ name: string; repo: () => string; argv: () => string[]; waits: boolean; expect: (s: NodeJS.Signals) => Ending }> = [
  { name: "gantry cage --no-watch", repo: () => plainRepo, argv: () => [CLI, "cage", "--no-watch", "--", "sh", "-c", STARTED], waits: true, expect: () => ({ code: 143, signal: null }) },
  { name: "gantry cage (watch)", repo: () => plainRepo, argv: () => [CLI, "cage", "--", "sh", "-c", STARTED], waits: true, expect: () => ({ code: 143, signal: null }) },
  { name: "gantry-cage --no-watch", repo: () => plainRepo, argv: () => [CAGE_BIN, "--no-watch", "--", "sh", "-c", STARTED], waits: true, expect: () => ({ code: 143, signal: null }) },
  { name: "gantry mcp serve", repo: () => plainRepo, argv: () => [CLI, "mcp", "serve"], waits: false, expect: (s) => ({ code: null, signal: s }) },
  { name: "gantry hook pre-push (waiting on stdin)", repo: () => plainRepo, argv: () => [CLI, "hook", "pre-push", "origin", "x"], waits: false, expect: (s) => ({ code: null, signal: s }) },
  { name: "gantry runtime exec (streaming)", repo: () => path.join(missionFixtures, "mission-pass"), argv: () => [CLI, "runtime", "exec", "--mission", MISSION, "--", "sh", "-c", STARTED], waits: true, expect: (s) => ({ code: null, signal: s }) },
  { name: "gantry runtime exec --no-stream", repo: () => path.join(missionFixtures, "mission-pass"), argv: () => [CLI, "runtime", "exec", "--mission", MISSION, "--no-stream", "--", "sh", "-c", STARTED], waits: true, expect: (s) => ({ code: null, signal: s }) },
];

// Each run has its own copy of the repository, so the cases run side by side.
describe("signal exits", { concurrency: true }, () => {
  for (const c of CASES) {
    for (const signal of ["SIGINT", "SIGTERM"] as const) {
      test(`${c.name}: ${signal} ends it as 4.1 does`, { timeout: 30_000 }, async () => {
        assert.deepEqual(await endingOf(c.repo(), c.argv(), signal, c.waits), c.expect(signal));
      });
    }
  }
});
