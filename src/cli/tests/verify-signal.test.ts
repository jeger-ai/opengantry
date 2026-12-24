// MSN-0487 (#400 S5.9c, owner decision): a signal to `gantry verify` stops the gate or the check with all it started,
// SIGTERM and then SIGKILL when it does not end, and gantry ends by that signal. In 4.1 the command under the shell was
// left running (--mission), or the signal waited for the check to end (--contract).
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { getRepoRoot } from "./test-git.js";
import { gitInitCommit, writeMiniGantryMission, writeMiniGantryRepo } from "./test-fixtures.js";
import { PLANNER_EMAIL } from "./test-shared.js";

const BIN = (name: string): string => path.join(getRepoRoot(), "dist", "cli", name);
const SCRIPTS = {
  graceful: "trap 'sleep 0.3; echo saved > \"$OUT/saved\"; exit 0' TERM; echo $$ > \"$OUT/pid\"; while :; do sleep 0.1; done",
  stubborn: "trap '' TERM INT; echo $$ > \"$OUT/pid\"; while :; do sleep 0.1; done",
};
const posix = { timeout: 60_000, skip: process.platform === "win32" };
const running = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const git = (cwd: string, ...args: string[]): string => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8" }).trim();

/** A repository with verify.yaml running `checks` at the base and one change after it. */
function contractRepo(checks: Record<string, string>): { dest: string; base: string } {
  const dest = fs.mkdtempSync(path.join(os.tmpdir(), "og-verify-signal-"));
  git(dest, "init", "-q");
  const list = Object.entries(checks).map(([name, run]) => `  - name: ${name}\n    run: ${JSON.stringify(run)}\n    expect: exit0\n`);
  fs.writeFileSync(path.join(dest, "verify.yaml"), `schema: opengantry.verify.v1\nchecks:\n${list.join("")}`);
  git(dest, "add", ".");
  git(dest, "commit", "-qm", "base");
  const base = git(dest, "rev-parse", "HEAD");
  fs.writeFileSync(path.join(dest, "a.txt"), "a\n");
  git(dest, "add", ".");
  git(dest, "commit", "-qm", "change");
  return { dest, base };
}

function missionRepo(gate: string): string {
  const dest = fs.mkdtempSync(path.join(os.tmpdir(), "og-verify-signal-m-"));
  writeMiniGantryRepo(dest, getRepoRoot());
  writeMiniGantryMission(dest, "MSN-0999", "evidence A", gate, "DONE", "m.yaml");
  gitInitCommit(dest, "[MSN-0999] legislate mission", PLANNER_EMAIL);
  return dest;
}

for (const mode of ["--mission", "--contract", "gantry-verify"] as const) {
  for (const kind of ["graceful", "stubborn"] as const) {
    test(`verify ${mode}: SIGTERM stops a ${kind} check under its shell, then ends by the signal`, posix, async () => {
      const out = fs.mkdtempSync(path.join(os.tmpdir(), "og-verify-signal-out-"));
      const script = path.join(out, "check.sh");
      fs.writeFileSync(script, SCRIPTS[kind]);
      // `; true` keeps the shell between gantry and the script: the script is a grandchild.
      const command = `sh ${script}; true`;
      const { dest, base } = mode === "--mission" ? { dest: missionRepo(command), base: "" } : contractRepo({ slow: command });
      const args = mode === "--mission" ? [BIN("index.js"), "verify", "--mission", ".gitagent/missions/m.yaml"] : mode === "--contract" ? [BIN("index.js"), "verify", "--contract", "--base", base] : [BIN("verify-bin.js"), "--base", base];
      const child = spawn(process.execPath, args, { cwd: dest, env: { ...process.env, OUT: out, GANTRY_PLANNER_EMAILS: PLANNER_EMAIL }, stdio: "ignore" });
      const ended = new Promise<NodeJS.Signals | null>((resolve) => child.on("exit", (_code, s) => resolve(s)));
      let pid = 0;
      try {
        for (let i = 0; pid === 0; i += 1) {
          assert.ok(i < 600 && child.exitCode === null, "the check starts within 30 s");
          await new Promise((r) => setTimeout(r, 50));
          if (fs.existsSync(path.join(out, "pid"))) pid = Number(fs.readFileSync(path.join(out, "pid"), "utf8"));
        }
        child.kill("SIGTERM");
        assert.equal(await ended, "SIGTERM");
        assert.equal(fs.existsSync(path.join(out, "saved")), kind === "graceful", "verify ended only after it had time to save its work");
        for (let i = 0; i < 40 && running(pid); i += 1) await new Promise((r) => setTimeout(r, 50)); // a killed process is listed until it is reaped
        assert.equal(running(pid), false, "the check is stopped");
      } finally {
        child.kill("SIGKILL");
        if (pid > 0 && running(pid)) process.kill(pid, "SIGKILL");
      }
    });
  }
}

test("verify --contract: a service one check leaves running is there for the next, and after a failing one", posix, () => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), "og-verify-service-"));
  const pidFile = path.join(out, "pid");
  const alive = `kill -0 $(cat ${pidFile})`;
  const { dest, base } = contractRepo({ start: `sleep 60 >/dev/null 2>&1 & echo $! > ${pidFile}`, use: alive, "start-and-fail": `sleep 60 >/dev/null 2>&1 & echo $! > ${pidFile}; exit 1`, "use-again": alive });
  const r = spawnSync(process.execPath, [BIN("index.js"), "verify", "--contract", "--base", base, "--json"], { cwd: dest, encoding: "utf8" });
  const result = JSON.parse(r.stdout) as { checks: { name: string; ok: boolean }[] };
  assert.deepEqual(result.checks.map((c) => [c.name, c.ok]), [["start", true], ["use", true], ["start-and-fail", false], ["use-again", true]]);
  spawnSync("sh", ["-c", `kill $(cat ${pidFile})`]);
});
