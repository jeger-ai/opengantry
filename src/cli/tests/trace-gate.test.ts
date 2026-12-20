import { runBridgeSync } from "#core/run-bridge.js";
import { bridgePlatform } from "#git/bridge-platform.js";
import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import fs from "node:fs";
import os from "node:os";
import { verifyTraceRows } from "#missions/trace-quote.js";
import { parseOptionalTimeoutMs } from "../output/cli-io.js";

test("verifyTraceRows: anchor line must contain quote", () => {
  const log = "line one\nline two evidence here\n";
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "og-trace-"));
  const p = path.join(dir, "EXECUTOR_LOG.md");
  fs.writeFileSync(p, log, "utf8");
  const ok = runBridgeSync(verifyTraceRows(p, [
    { dodId: "1", traceQuote: "evidence here", anchor: "2", status: "PASS" as const },
  ]), bridgePlatform());
  assert.equal(ok.failures.length, 0);
  const bad = runBridgeSync(verifyTraceRows(
    p,
    [{ dodId: "1", traceQuote: "evidence here", anchor: "1", status: "PASS" as const }],
    { strictTrace: true },
  ), bridgePlatform());
  assert.ok(bad.failures.length > 0);
});

test("verifyTraceRows: missing EXECUTOR_LOG", () => {
  const p = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "og-trace-miss-")), "nope.md");
  const result = runBridgeSync(verifyTraceRows(p, [
    { dodId: "1", traceQuote: "x", anchor: "1", status: "PASS" as const },
  ]), bridgePlatform());
  assert.equal(result.failures.length, 1);
  assert.match(result.failures[0]!.reason, /EXECUTOR_LOG missing/);
});


test("verifyTraceRows: numeric anchor out of range", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "og-trace-range-"));
  const p = path.join(dir, "EXECUTOR_LOG.md");
  fs.writeFileSync(p, "one line only\n", "utf8");
  const row = { dodId: "1", traceQuote: "one line only", anchor: "9", status: "PASS" as const };
  const strict = runBridgeSync(verifyTraceRows(p, [row], { strictTrace: true }), bridgePlatform());
  assert.ok(strict.failures.length > 0);
  assert.match(strict.failures[0]!.reason, /out of range/);
  const auto = runBridgeSync(verifyTraceRows(p, [row]), bridgePlatform());
  assert.equal(auto.failures.length, 0);
  assert.equal(auto.warnings.length, 1);
  assert.equal(auto.warnings[0]!.foundLine, 1);
  assert.equal(auto.warnings[0]!.autoResolved, true);
});


test("verifyTraceRows: freeform anchor same line as quote", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "og-trace-free-"));
  const p = path.join(dir, "EXECUTOR_LOG.md");
  fs.writeFileSync(p, "prefix | evidence | suffix\n", "utf8");
  const result = runBridgeSync(verifyTraceRows(p, [
    { dodId: "1", traceQuote: "evidence", anchor: "|", status: "PASS" as const },
  ]), bridgePlatform());
  assert.equal(result.failures.length, 0);
});


test("parseOptionalTimeoutMs: rejects junk", () => {
  const okNum = parseOptionalTimeoutMs("12");
  assert.ok(okNum.ok && okNum.ms === 12);
  const bad = parseOptionalTimeoutMs("nope");
  assert.equal(bad.ok, false);
});


test("verifyTraceRows: auto-fuzzy resolves line drift by default", () => {
  const lines = ["", "", "", "", "", "example trace line for gantry verify"];
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "og-trace-fuzzy-"));
  const p = path.join(dir, "EXECUTOR_LOG.md");
  fs.writeFileSync(p, `${lines.join("\n")}\n`, "utf8");
  const row = {
    dodId: "1",
    traceQuote: "example trace line for gantry verify",
    anchor: "1",
    status: "PASS" as const,
  };
  const strictOnly = runBridgeSync(verifyTraceRows(p, [row], { strictTrace: true }), bridgePlatform());
  assert.ok(strictOnly.failures.length > 0);
  const auto = runBridgeSync(verifyTraceRows(p, [row]), bridgePlatform());
  assert.equal(auto.failures.length, 0);
  assert.equal(auto.warnings.length, 1);
  assert.equal(auto.warnings[0]!.foundLine, 6);
  assert.equal(auto.warnings[0]!.autoResolved, true);
});

