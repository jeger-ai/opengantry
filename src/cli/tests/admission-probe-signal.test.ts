// MSN-0488 (#400 S5.9d): a signal during `gantry admission probe` stops the sandbox run and the broker it started and
// removes its temporary folders before gantry ends by that signal. In 4.1 all three were left behind. The runtime, bwrap
// and socat are stand-ins: the first sandbox run, the control, only waits. The broker launcher is tested by itself.
import net from "node:net";
import test, { mock } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Effect } from "effect";
import { fixtureScoped } from "#cage/sandbox-probe/fixture.js";
import { runSandboxProbeEffect } from "#cage/sandbox-probe/probe.js";
import { runTest } from "#core/testing/run-test.js";
import { getRepoRoot } from "./test-git.js";
import { PlatformLive } from "#git/platform.js";
import { brokerLauncher } from "../commands/admission.js";

const CLI = path.join(getRepoRoot(), "dist", "cli", "index.js");
const SRT = `require("node:fs").writeFileSync(__dirname + "/../waiting", String(process.pid)); setInterval(() => {}, 1000);`;

/** The running processes whose command line names `text`. */
const naming = (text: string): string[] =>
  fs.readdirSync("/proc").filter((pid) => {
    try {
      return /^\d+$/.test(pid) && fs.readFileSync(`/proc/${pid}/cmdline`, "utf8").includes(text);
    } catch {
      return false;
    }
  });

test("admission probe: SIGTERM stops the sandbox run and removes the fixture", { timeout: 60_000, skip: process.platform !== "linux" }, async () => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "og-probe-signal-")));
  const dir = (name: string): string => {
    fs.mkdirSync(path.join(base, name), { recursive: true });
    return path.join(base, name);
  };
  const runtime = dir("runtime");
  fs.writeFileSync(path.join(runtime, "package.json"), JSON.stringify({ name: "@anthropic-ai/sandbox-runtime", version: "0.0.0-test" }));
  fs.writeFileSync(path.join(dir("runtime/dist"), "cli.js"), SRT);
  for (const name of ["bwrap", "socat"]) fs.writeFileSync(path.join(dir("bin"), name), "#!/bin/sh\necho stand-in\n", { mode: 0o755 });
  const tmp = dir("tmp");
  const env = { ...process.env, TMPDIR: tmp, PATH: `${path.join(base, "bin")}:${process.env.PATH ?? ""}` };
  const child = spawn(process.execPath, [CLI, "admission", "probe", "--diagnostic", "--runtime", path.join(runtime, "dist", "cli.js")], { cwd: getRepoRoot(), env, stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  child.stdout.on("data", (d: Buffer) => (out += d.toString("utf8")));
  child.stderr.on("data", (d: Buffer) => (out += d.toString("utf8")));
  const ended = new Promise<string>((resolve) => child.on("exit", (code, signal) => resolve(String(signal ?? code))));
  try {
    for (let i = 0; !fs.existsSync(path.join(runtime, "waiting")); i += 1) {
      assert.ok(i < 1000 && child.exitCode === null, `the control starts within 50 s: ${out.slice(-2000)}`);
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.ok(naming(tmp).length >= 1, "the sandbox run is running");
    child.kill("SIGTERM");
    assert.equal(await ended, "SIGTERM");
    assert.deepEqual(naming(tmp), [], "no process of the probe is left");
    assert.deepEqual(fs.readdirSync(tmp), [], "no temporary folder is left");
  } finally {
    child.kill("SIGKILL");
    for (const pid of naming(tmp)) process.kill(Number(pid), "SIGKILL");
  }
});

test("admission probe: the broker of a canary stops with its scope, also when the canary is interrupted", { timeout: 60_000, skip: process.platform !== "linux" }, async () => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "og-probe-broker-")));
  const socket = path.join(base, "s", "broker.sock");
  const canary = Effect.gen(function* () {
    const fx = yield* fixtureScoped({ npm: false, broker: true });
    const handle = yield* brokerLauncher(true)(fx, socket);
    assert.ok(handle.socket === socket && fs.existsSync(socket), "the broker listens");
    assert.equal(naming(socket).length, 1, "the broker runs");
    return yield* Effect.interrupt;
  });
  await assert.rejects(runTest(Effect.scoped(canary), PlatformLive), /interrupt/i);
  assert.deepEqual(naming(socket), [], "the broker is stopped");
  assert.equal(fs.existsSync(socket), false, "it closed its socket itself");
});

test("admission probe: a fixture whose folder cannot be resolved is removed", async () => {
  const realpath = fs.realpathSync;
  let made = "";
  const failing = mock.method(fs, "realpathSync", ((p: string) => {
    if (!path.basename(p).startsWith("og-canary-")) return realpath(p);
    made = p;
    throw new Error("EIO: i/o error, realpath");
  }) as typeof fs.realpathSync);
  try {
    await assert.rejects(runTest(Effect.scoped(fixtureScoped({ npm: false })), PlatformLive), /EIO/);
  } finally {
    failing.mock.restore();
  }
  assert.ok(made !== "", "the folder was made");
  assert.equal(fs.existsSync(made), false, "it is removed");
});

// The probe's own listeners: the unix socket first, then a pair of ports, an IPv6 one, and UDP.
for (const [name, fails] of [["the first port", 0], ["the adjacent port", 1]] as const) {
  test(`admission probe: no listener stays open when ${name} cannot be bound`, { skip: process.platform !== "linux" }, async () => {
    const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "og-probe-listen-")));
    const listen = net.Server.prototype.listen;
    const opened: net.Server[] = [];
    const failing = mock.method(net.Server.prototype, "listen", function (this: net.Server, ...args: unknown[]) {
      const at = args[0] === 0 ? 0 : 1;
      if (typeof args[0] === "number" && at === fails) {
        queueMicrotask(() => this.emit("error", new Error("EADDRINUSE")));
        return this;
      }
      opened.push(this);
      return (listen as (...a: unknown[]) => net.Server).apply(this, args);
    } as typeof listen);
    const runtime = { cli: path.join(base, "no-runtime.js"), root: path.join(base, "runtime"), version: "0", digest: "0", seccompHelper: null };
    const probe = runSandboxProbeEffect({ runtime, diagnostic: true, generatePolicy: () => Effect.succeed('{"sandbox":{"enabled":true}}') } as unknown as Parameters<typeof runSandboxProbeEffect>[0]);
    try {
      await assert.rejects(runTest(probe, PlatformLive), /no free pair of loopback ports/);
    } finally {
      failing.mock.restore();
    }
    assert.ok(opened.length >= 1, "the unix socket was opened");
    assert.deepEqual(opened.filter((s) => s.listening), [], "every opened listener is closed");
  });
}
