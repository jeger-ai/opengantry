// MSN-0549 (#400): a signal while `gantry cage` or `gantry cage watch` still starts. Before the cage has its own traps
// the signal ends it as it did (the process dies by the signal, no command runs), but what the start made is gone: the
// temporary index folder, the start lock and the journal.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { gitChildEnv } from "#git/git-env.js";
import { getRepoRoot } from "./test-git.js";
import { EFFECT_IMPORTS } from "./test-shared.js";

const POSIX_ONLY = { skip: process.platform === "win32" ? "signal based" : false, concurrency: 4 };
const DIST = path.join(getRepoRoot(), "dist");
const REAL_GIT = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim();

/** A committed repository, a temp dir of its own, and a `git` that waits (and says so) at the run `at` matches. */
function fixture(at: string) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "og-cage-start-")));
  const [repo, tmp, bin, reached] = [path.join(dir, "repo"), path.join(dir, "tmp"), path.join(dir, "bin"), path.join(dir, "reached")];
  for (const d of [path.join(repo, "src"), tmp, bin]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(repo, "src", "a.ts"), "export const a = 1;\n");
  fs.writeFileSync(path.join(repo, ".env"), "TOKEN=1\n");
  for (const args of [["init", "-q", "-b", "main"], ["add", "-A"], ["commit", "-q", "-m", "base"]]) {
    const r = spawnSync(REAL_GIT, ["-c", "user.email=fixture@example.com", "-c", "user.name=Fixture", "-c", "commit.gpgsign=false", ...args], { cwd: repo, env: gitChildEnv(), encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
  }
  fs.writeFileSync(path.join(bin, "git"), `#!/bin/sh\ncase "$GIT_INDEX_FILE $*" in ${at}) if [ ! -e '${reached}' ]; then : > '${reached}'; exec sleep 20; fi;; esac\nexec '${REAL_GIT}' "$@"\n`, { mode: 0o755 });
  return { repo, tmp, reached, env: { ...gitChildEnv(), TMPDIR: tmp, PATH: `${bin}${path.delimiter}${process.env.PATH ?? ""}` } };
}

const AT = {
  "while it fills the temporary index": "*gantry-cage-scope-*",
  "after the journal is written": "*'rev-parse --verify -q HEAD'",
};
/** A watch on a terminal of its own, under the runner and with the hand-over the CLI uses. */
const WATCH = `
  import { EventEmitter } from "node:events";
  ${EFFECT_IMPORTS}
  import { Effect, Runtime } from ${JSON.stringify(import.meta.resolve("effect"))};
  import { releaseSignals, runMain } from ${JSON.stringify(path.join(DIST, "packages", "git", "src", "cli-platform.js"))};
  import { runCageWatchEffect } from ${JSON.stringify(path.join(DIST, "packages", "cage", "src", "cage-watch-run.js"))};
  const input = Object.assign(new EventEmitter(), { isTTY: true, setRawMode() {}, resume() {}, pause() {} });
  runMain(Effect.provide(runCageWatchEffect({ input, allowOnly: ["src"], notify: false, onTrapped: releaseSignals }), CagePlatformLive), { disableErrorReporting: false, teardown: Runtime.defaultTeardown });`;
/** A session that gets its signal in synchronous work right before the command starts, on a terminal: node delivers it a turn later. */
const LATE = (signal: string): string => `
  ${EFFECT_IMPORTS}
  import { Effect, Runtime } from ${JSON.stringify(import.meta.resolve("effect"))};
  import { releaseSignals, runMain } from ${JSON.stringify(path.join(DIST, "packages", "git", "src", "cli-platform.js"))};
  import { runCageEffect } from ${JSON.stringify(path.join(DIST, "packages", "cage", "src", "cage-run.js"))};
  const onStart = () => {
    process.kill(process.pid, ${JSON.stringify(signal)});
    for (const until = Date.now() + 100; Date.now() < until; );
  };
  runMain(Effect.provide(runCageEffect({ command: ["sh", "-c", "touch src/ran"], allowOnly: ["src"], interactive: true, onStart, onTrapped: releaseSignals }), CagePlatformLive), { disableErrorReporting: false, teardown: Runtime.defaultTeardown });`;
const RUNS = [
  { name: "gantry cage", argv: [path.join(DIST, "cli", "index.js"), "cage", "--allow-only", "src", "--", "sh", "-c", "touch src/ran"], at: Object.keys(AT) },
  { name: "gantry cage watch", argv: ["--input-type=module", "-e", WATCH], at: ["while it fills the temporary index"] },
] as const;

function assertNothingLeft(f: { repo: string; tmp: string }): void {
  // The session log stays, as after every run: its path was shown when the session started.
  assert.deepEqual(fs.readdirSync(f.tmp).filter((n) => !/^gantry-cage-\d+-[0-9a-f]+\.log$/.test(n)), [], "no temporary folder is left");
  // The cage's own object store may stay, as after a refused start; the next run uses and removes it.
  const left = fs.readdirSync(path.join(f.repo, ".git")).filter((n) => n.includes("cage")).flatMap((n) => fs.readdirSync(path.join(f.repo, ".git", n)));
  assert.deepEqual(left.filter((n) => n !== "objects"), [], "no journal and no lock is left");
  assert.equal(fs.existsSync(path.join(f.repo, "src", "ran")), false, "the command never ran");
}

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  test(`gantry cage: ${signal} in the last synchronous work before the command starts ends the start and leaves nothing`, POSIX_ONLY, () => {
    const f = fixture("never");
    const r = spawnSync(process.execPath, ["--input-type=module", "-e", LATE(signal)], { cwd: f.repo, env: f.env, encoding: "utf8", timeout: 60_000 });
    assert.deepEqual([r.status, r.signal], [null, signal], r.stderr);
    assertNothingLeft(f);
  });
}

for (const run of RUNS) {
  for (const where of run.at) {
    for (const signal of ["SIGINT", "SIGTERM"] as const) {
      test(`${run.name}: ${signal} ${where} ends the start and leaves nothing`, POSIX_ONLY, async () => {
        const f = fixture(AT[where as keyof typeof AT]);
        const child = spawn(process.execPath, run.argv, { cwd: f.repo, env: f.env, stdio: ["ignore", "ignore", "pipe"] });
        let stderr = "";
        child.stderr.on("data", (d: Buffer) => (stderr += d.toString()));
        const ended = new Promise<unknown>((resolve) => child.on("exit", (code, sig) => resolve({ code, sig })));
        try {
          const until = Date.now() + 30_000;
          while (!fs.existsSync(f.reached) && child.exitCode === null && Date.now() < until) await new Promise((r) => setTimeout(r, 10));
          assert.ok(fs.existsSync(f.reached), `the start did not get there: ${stderr}`);
          assert.notDeepEqual(fs.readdirSync(f.tmp), [], "the start has its temporary folder");
          child.kill(signal);
          assert.deepEqual(await ended, { code: null, sig: signal }, stderr);
        } finally {
          child.kill("SIGKILL");
        }
        assertNothingLeft(f);
      });
    }
  }
}
