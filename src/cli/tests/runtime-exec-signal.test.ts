// MSN-0486 (#400 S5.9b, owner decision): a signal to `gantry runtime exec` stops the worker first, SIGTERM and then
// SIGKILL when it does not end, and gantry ends by that signal. In 4.1 the worker was left running.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { getRepoRoot } from "./test-git.js";
import { writeRuntimeExecRepo } from "./test-fixtures.js";

const CLI = path.join(getRepoRoot(), "dist", "cli", "index.js");
const WORKERS = {
  ordinary: "echo $$ > \"$OUT/pid\"; exec sleep 60",
  graceful: "trap 'echo saved > \"$OUT/saved\"; exit 0' TERM; echo $$ > \"$OUT/pid\"; while :; do sleep 0.1; done",
  stubborn: "trap '' TERM INT; echo $$ > \"$OUT/pid\"; while :; do sleep 0.1; done",
};
const running = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

for (const [worker, signal] of [["ordinary", "SIGINT"], ["graceful", "SIGTERM"], ["stubborn", "SIGTERM"]] as const) {
  test(`runtime exec: ${signal} stops ${worker === "ordinary" ? "an" : "a"} ${worker} worker, then ends gantry by the signal`, { timeout: 60_000, skip: process.platform === "win32" }, async () => {
    const dest = fs.mkdtempSync(path.join(os.tmpdir(), "og-runtime-signal-"));
    const out = fs.mkdtempSync(path.join(os.tmpdir(), "og-runtime-signal-out-"));
    writeRuntimeExecRepo(dest, getRepoRoot(), []);
    execFileSync("git", ["init", "-q"], { cwd: dest });
    fs.mkdirSync(path.join(dest, ".gitagent/foreman/skills"), { recursive: true });
    fs.writeFileSync(path.join(dest, ".gitagent/foreman/skills/ui.md"), "# ui\n");
    const pidFile = path.join(out, "pid");
    const child = spawn(process.execPath, [CLI, "runtime", "exec", "--mission", ".gitagent/missions/runtime.yaml", "--", "sh", "-c", WORKERS[worker]], {
      cwd: dest,
      env: { ...process.env, OUT: out },
      stdio: "ignore",
    });
    const ended = new Promise<NodeJS.Signals | null>((resolve) => child.on("exit", (_code, s) => resolve(s)));
    let pid = 0;
    try {
      for (let i = 0; pid === 0; i += 1) {
        assert.ok(i < 600, "the worker starts within 30 s");
        await new Promise((r) => setTimeout(r, 50));
        if (fs.existsSync(pidFile)) pid = Number(fs.readFileSync(pidFile, "utf8"));
      }
      child.kill(signal);
      assert.equal(await ended, signal);
      assert.equal(running(pid), false, "the worker is stopped");
      assert.equal(fs.existsSync(path.join(out, "saved")), worker === "graceful");
    } finally {
      child.kill("SIGKILL");
      if (pid > 0 && running(pid)) process.kill(pid, "SIGKILL");
    }
  });
}
