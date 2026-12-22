/**
 * gxt_doctor MCP handler: the readiness checks that decide whether a repository works.
 */
import { PlatformLive } from "#git/platform.js";
import { runTest } from "#core/testing/run-test.js";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { handleDoctor, type DoctorMcpResult } from "../mcp/mcp-doctor.js";
import type { McpFailure } from "../mcp/mcp-governance-shared.js";
import { getRepoRoot } from "./test-git.js";
import { writeMiniGantryRepo, gitInitCommit } from "./test-fixtures.js";
import { PLANNER_EMAIL } from "./test-shared.js";

async function withCwd<T>(dir: string, fn: () => Promise<T>): Promise<T> {
  const prev = process.cwd();
  process.chdir(dir);
  try {
    return await fn();
  } finally {
    process.chdir(prev);
  }
}

function miniRepo(): string {
  const dest = fs.mkdtempSync(path.join(os.tmpdir(), "og-mcp-doctor-"));
  writeMiniGantryRepo(dest, getRepoRoot());
  gitInitCommit(dest, "[MSN-0999] init", PLANNER_EMAIL);
  return dest;
}

function isReady(result: DoctorMcpResult | McpFailure): result is DoctorMcpResult {
  return result.status === "ok" || result.status === "fail";
}

test("handleDoctor: reports the decisive checks and no advisory ones", async () => {
  const dest = miniRepo();
  const result = await withCwd(dest, () => runTest(handleDoctor(), PlatformLive));
  assert.ok(isReady(result), `expected ok|fail, got ${JSON.stringify(result)}`);
  const joined = result.lines.map((l) => l.message).join("\n");
  assert.match(joined, /Planner allowlist/);
  assert.match(joined, /core\.hooksPath/);
  assert.match(joined, /substrate version/);
  assert.doesNotMatch(joined, /adapter preflight|detected agent wiring|architecture pointer|refs\/gxt\/ledger|BYPASS/);
});

test("handleDoctor: error path returns DOCTOR_FAILED outside a gantry repo", async () => {
  const dest = fs.mkdtempSync(path.join(os.tmpdir(), "og-mcp-doctor-empty-"));
  const result = await withCwd(dest, () => runTest(handleDoctor(), PlatformLive));
  assert.equal(result.status, "error");
  if (result.status !== "error") return;
  assert.equal(result.error.code, "DOCTOR_FAILED");
  assert.equal(result.error.retryable, true);
  assert.ok(result.error.message.length > 0);
});
