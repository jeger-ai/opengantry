// MSN-0470 (#400 S4.3a, A4.3): no temporary directory of a cage watch survives SIGTERM or SIGINT on the watch process,
// or an interrupt of runCageWatchEffect; the pending change is restored and the journal removed, as Ctrl-C does.
import { EFFECT_IMPORTS } from "./test-shared.js";
import { runTest } from "#core/testing/run-test.js";
import { PlatformLive } from "#git/platform.js";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import { spawn, spawnSync } from "node:child_process";
import { Effect, Fiber } from "effect";
import { CagePlatformLive } from "#git/platform.js";
import { getRepoRoot } from "./test-git.js";
import { gitChildEnv } from "#git/git-env.js";
import { runBridgePromise } from "#core/run-bridge.js";
import { runCageWatchEffect } from "#cage/cage-watch-run.js";
import { resolveCageJournalDirEffect } from "#cage/cage-journal.js";

const POSIX_ONLY = { skip: process.platform === "win32" ? "signal based" : false };
const SECRET = "TOKEN=SECRET-MARKER-7c1";
const SCOPE_DIR = /^gantry-cage-scope-/;

/** A committed repo with a tracked `.env` outside the allowed `src/`, and a fresh temp dir for the watch. */
function fixture(prefix: string): { dest: string; tmp: string } {
  const dest = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `${prefix}tmp-`)));
  const git = (...args: string[]): void => {
    const r = spawnSync("git", ["-c", "user.email=fixture@example.com", "-c", "user.name=Fixture", "-c", "commit.gpgsign=false", ...args], {
      cwd: dest,
      env: gitChildEnv(),
      encoding: "utf8",
    });
    assert.equal(r.status, 0, r.stderr);
  };
  git("init", "-q", "-b", "main");
  fs.mkdirSync(path.join(dest, "src"));
  fs.writeFileSync(path.join(dest, "src", "a.ts"), "export const a = 1;\n");
  fs.writeFileSync(path.join(dest, ".env"), `${SECRET}\n`);
  git("add", "-A");
  git("commit", "-q", "-m", "base");
  return { dest, tmp };
}

async function assertNothingLeft(dest: string, tmp: string): Promise<void> {
  assert.deepEqual(fs.readdirSync(tmp).filter((n) => SCOPE_DIR.test(n)), [], "no scope dir is left");
  assert.equal(fs.readFileSync(path.join(dest, ".env"), "utf8"), `${SECRET}\n`, ".env restored");
  assert.equal(fs.existsSync(await runTest(resolveCageJournalDirEffect(dest), PlatformLive)), false, "the journal is removed");
}

/** A fake raw-mode terminal; the watch tampers `.env` once it starts and reports the prompt through `onPrompt`. */
function watchOptions(dest: string, onPrompt: () => void) {
  const input = Object.assign(new EventEmitter(), { isTTY: true, setRawMode: () => undefined, resume: () => undefined, pause: () => undefined });
  const say = (line: string): void => {
    if (line.includes("watching")) fs.writeFileSync(path.join(dest, ".env"), "TOKEN=tampered\n");
    if (line.includes(".env changed")) onPrompt();
  };
  return { cwd: dest, input, allowOnly: ["src"], watchIntervalMs: 30, notify: false as const, bell: () => undefined, say };
}

for (const signal of ["SIGTERM", "SIGINT"] as const) {
  test(`cage watch interrupt: ${signal} restores, removes the journal and leaves no temp dir (A4.3)`, POSIX_ONLY, async () => {
    const { dest, tmp } = fixture(`og-cage-watch-${signal.toLowerCase()}-`);
    const mod = path.join(getRepoRoot(), "dist", "packages", "cage", "src", "cage-watch-run.js");
    const script = `
      import { EventEmitter } from "node:events";
      import fs from "node:fs";
      ${EFFECT_IMPORTS}
      import { runCageWatchEffect } from ${JSON.stringify(mod)};
      const input = Object.assign(new EventEmitter(), { isTTY: true, setRawMode() {}, resume() {}, pause() {} });
      const report = await runTest(runCageWatchEffect({ cwd: ${JSON.stringify(dest)}, input, allowOnly: ["src"], watchIntervalMs: 30, notify: false, bell() {},
        say(line) {
          if (line.includes("watching")) fs.writeFileSync(".env", "TOKEN=tampered\\n");
          if (line.includes(".env changed")) process.stdout.write("PROMPTED\\n");
        } }), CagePlatformLive);
      process.stdout.write(JSON.stringify({ trapped: report.trapped_signal, outcomes: report.decisions.map((d) => d.outcome) }) + "\\n");`;
    const child = spawn(process.execPath, ["--input-type=module", "-e", script], { cwd: dest, env: { ...gitChildEnv(), TMPDIR: tmp }, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stderr.on("data", (d: Buffer) => (stderr += d.toString()));
    const exit = new Promise<number | null>((resolve) => child.on("exit", (code) => resolve(code)));
    await new Promise<void>((resolve) =>
      child.stdout.on("data", (d: Buffer) => {
        stdout += d.toString();
        if (stdout.includes("PROMPTED")) resolve();
      }),
    );
    assert.equal(fs.readdirSync(tmp).filter((n) => SCOPE_DIR.test(n)).length, 1, "the scope dir exists while the watch runs");
    child.kill(signal);
    assert.equal(await exit, 0, stderr);
    const report = JSON.parse(stdout.trim().split("\n").at(-1)!) as { trapped: string; outcomes: string[] };
    assert.deepEqual(report, { trapped: signal, outcomes: ["rejected"] });
    await assertNothingLeft(dest, tmp);
  });
}

test("cage watch interrupt: interrupting runCageWatchEffect restores, removes the journal and leaves no temp dir (A4.3)", POSIX_ONLY, async () => {
  const { dest, tmp } = fixture("og-cage-watch-interrupt-");
  const previous = process.env.TMPDIR;
  process.env.TMPDIR = tmp;
  try {
    let prompted = false;
    const run = Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(runCageWatchEffect(watchOptions(dest, () => (prompted = true))));
      while (!prompted) yield* Effect.sleep(20);
      assert.equal(fs.readdirSync(tmp).filter((n) => SCOPE_DIR.test(n)).length, 1, "the scope dir exists while the watch runs");
      yield* Fiber.interrupt(fiber);
    });
    await runBridgePromise(run, CagePlatformLive);
    await assertNothingLeft(dest, tmp);
  } finally {
    if (previous === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previous;
  }
});
