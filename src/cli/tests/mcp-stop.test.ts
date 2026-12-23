// MSN-0488 (#400 S5.9d, owner decision): `gantry mcp serve` stops the command gxt_verify or gxt_runtime_exec runs when the
// client cancels the call, when a signal ends the server and when the client disconnects. In 4.1 it kept running.
import test from "node:test";
import assert from "node:assert/strict";
import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { getRepoRoot } from "./test-git.js";
import { gitInitCommit, writeMiniGantryMission, writeMiniGantryRepo } from "./test-fixtures.js";
import { PLANNER_EMAIL } from "./test-shared.js";

const CLI = path.join(getRepoRoot(), "dist", "cli", "index.js");
const MISSION = ".gitagent/missions/m.yaml";
const posix = { timeout: 60_000, skip: process.platform === "win32" };
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const running = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const until = async (what: string, ready: () => boolean): Promise<void> => {
  for (let i = 0; !ready(); i += 1) {
    assert.ok(i < 600, `${what} within 30 s`);
    await sleep(50);
  }
};

interface Session {
  child: ChildProcessWithoutNullStreams;
  send: (message: object) => void;
  call: (id: number, name: string, args: object) => void;
  answers: () => { id?: number; result?: { content: { text: string }[] } }[];
  ended: Promise<string>;
}

function serve(gate: string): Session {
  const dest = fs.mkdtempSync(path.join(os.tmpdir(), "og-mcp-stop-"));
  writeMiniGantryRepo(dest, getRepoRoot());
  writeMiniGantryMission(dest, "MSN-0999", "evidence A", gate, "DONE", "m.yaml");
  gitInitCommit(dest, "[MSN-0999] legislate mission", PLANNER_EMAIL);
  const child = spawn(process.execPath, [CLI, "mcp", "serve"], { cwd: dest, env: { ...process.env, GANTRY_PLANNER_EMAILS: PLANNER_EMAIL } });
  let out = "";
  child.stdout.on("data", (d: Buffer) => (out += d.toString("utf8")));
  child.stderr.resume();
  const ended = new Promise<string>((resolve) => child.on("exit", (code, signal) => resolve(String(signal ?? code))));
  const send = (message: object): void => void child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  send({ id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "0" } } });
  send({ method: "notifications/initialized" });
  return {
    child,
    send,
    call: (id, name, args) => send({ id, method: "tools/call", params: { name, arguments: args } }),
    answers: () => out.split("\n").filter(Boolean).map((l) => JSON.parse(l) as { id?: number; result?: { content: { text: string }[] } }),
    ended,
  };
}

for (const tool of ["gxt_runtime_exec", "gxt_verify"]) {
  for (const event of ["cancel", "SIGTERM", "disconnect"] as const) {
    test(`mcp serve: ${event} stops the command ${tool} runs`, posix, async () => {
      const out = fs.mkdtempSync(path.join(os.tmpdir(), "og-mcp-stop-out-"));
      const pidFile = path.join(out, "pid");
      const script = path.join(out, "run.sh");
      fs.writeFileSync(script, `echo $$ > ${pidFile}\nexec sleep 60\n`);
      const s = serve(`sh ${script}`);
      let pid = 0;
      try {
        s.call(2, tool, tool === "gxt_verify" ? { mission_file_path: MISSION } : { mission_file_path: MISSION, command: ["sh", script] });
        await until("the command starts", () => fs.existsSync(pidFile) && (pid = Number(fs.readFileSync(pidFile, "utf8"))) > 0);
        if (event === "cancel") s.send({ method: "notifications/cancelled", params: { requestId: 2 } });
        else if (event === "disconnect") s.child.stdin.end();
        else s.child.kill(event);
        await until("the command stops", () => !running(pid));
        if (event === "cancel") {
          s.call(3, "gxt_resolve_mission", {});
          await until("the server answers the next call", () => s.answers().some((a) => a.id === 3));
          assert.equal(s.answers().some((a) => a.id === 2), false, "a cancelled call gets no answer");
        } else assert.equal(await s.ended, event === "disconnect" ? "0" : event);
      } finally {
        s.child.kill("SIGKILL");
        if (pid > 0 && running(pid)) process.kill(pid, "SIGKILL");
      }
    });
  }
}

test("mcp serve: calls sent before stdin closes are answered, the quick ones in the order they came", posix, async () => {
  const s = serve("echo DONE");
  const pinned = { mission_file_path: MISSION };
  s.call(2, "gxt_resolve_mission", {});
  s.call(3, "gxt_pin_mission", pinned);
  s.call(4, "gxt_resolve_mission", {});
  s.call(5, "gxt_doctor", {});
  s.child.stdin.end();
  assert.equal(await s.ended, "0");
  const answers = s.answers().filter((a) => (a.id ?? 0) > 1);
  assert.deepEqual(answers.map((a) => a.id), [2, 3, 4, 5]);
  const status = answers.map((a) => (JSON.parse(a.result!.content[0]!.text) as { status: string }).status);
  assert.deepEqual(status.slice(0, 3), ["unpinned", "pinned", "resolved"]);
});
