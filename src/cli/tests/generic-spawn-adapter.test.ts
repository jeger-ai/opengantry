import { PlatformTest } from "#git/testing/platform-test.js";
import { Effect } from "effect";
import { PlatformLive } from "#git/platform.js";
import { runBridgePromise } from "#core/run-bridge.js";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import { genericSpawnAdapter } from "#missions/gate-adapters/generic-spawn-adapter.js";
import type { GateExecAdapter } from "#missions/gate-adapters/gate-adapter-types.js";

function ctx(dir: string, logPath: string, successSubstring: string | null = null) {
  return { cwd: dir, gateLogPath: logPath, successSubstring };
}

describe("genericSpawnAdapter", () => {
  it("streams output to gateLogPath without buffering in result", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "og-generic-spawn-"));
    const logPath = path.join(dir, "gate.log");
    const result = await runBridgePromise(genericSpawnAdapter(`bash -lc "echo noisy-output; exit 0"`, ctx(dir, logPath)), PlatformLive);
    assert.equal(result.exitCode, 0);
    assert.equal(result.findings.length, 0);
    assert.ok(fs.readFileSync(logPath, "utf8").includes("noisy-output"));
    assert.equal("stdout" in result, false);
  });

  it("closes write stream after execute resolves", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "og-generic-spawn-close-"));
    const logPath = path.join(dir, "gate.log");
    await runBridgePromise(genericSpawnAdapter("true", ctx(dir, logPath)), PlatformLive);
    const fd = fs.openSync(logPath, "r+");
    fs.closeSync(fd);
  });

  it("non-zero exit yields one coarse finding", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "og-generic-spawn-fail-"));
    const logPath = path.join(dir, "gate.log");
    const result = await runBridgePromise(genericSpawnAdapter("false", ctx(dir, logPath)), PlatformLive);
    assert.notEqual(result.exitCode, 0);
    assert.equal(result.findings.length, 1);
    assert.equal(result.findings[0]!.failed_gate, "gate");
  });

  it("successSubstring matches after close even when split across writes", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "og-generic-spawn-sub-"));
    const logPath = path.join(dir, "gate.log");
    const result = await runBridgePromise(genericSpawnAdapter(
      `node -e "process.stdout.write('PA'); process.stdout.write('SS');"`,
      ctx(dir, logPath, "PASS"),
    ), PlatformLive);
    assert.equal(result.exitCode, 0);
    assert.equal(result.findings.length, 0);
  });

  it("closes the gate log when the spawn fails", async () => {
    // MSN-0452: the log is a scoped FsService sink, so a spawn that fails closes it with the scope (it replaced the
    // destroy-on-throw helper of node's spawn).
    const files = new Map<string, string>();
    const layer = PlatformTest(() => ({ broken: "EMFILE" }), files);
    const failed = await runBridgePromise(Effect.flip(genericSpawnAdapter("true", ctx("/tmp", "/tmp/gate.log"))), layer);
    assert.equal(failed._tag, "ProcBroken");
    assert.match(failed.message, /EMFILE/);
    assert.equal(files.get("/tmp/gate.log"), "", "the log was opened and closed empty");
  });
});

describe("gateExecAdapter", () => {
  it("custom adapter can replace generic spawn", async () => {
    let called = false;
    const adapter: GateExecAdapter = (_command, _ctx) =>
      Effect.sync(() => {
        called = true;
        return {
          exitCode: 0,
          adapter_id: "test",
          findings: [],
        };
      });
    const result = await runBridgePromise(adapter("true", {
      cwd: process.cwd(),
      gateLogPath: "/tmp/unused.log",
      successSubstring: null,
    }), PlatformLive);
    assert.equal(called, true);
    assert.equal(result.exitCode, 0);
  });
});
