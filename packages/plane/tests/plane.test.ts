import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { RUN_RECORD_SCHEMA, type RunRecord } from "#core/run-record.js";
import { runTest } from "#core/testing/run-test.js";
import { PlatformLive } from "#git/platform.js";
import { readExportEnvelope, writeExportEnvelope } from "../src/ledger-export.js";
import { Clock, Duration, Effect } from "effect";
import { buildLedgerEntry, entryHash, genesisPrevHash } from "../src/ledger-entry.js";
import { ledgerCasBackoff } from "../src/ledger-append.js";
import { depsRefForRepo, depsSlug, gitUrlForRepo } from "../src/deps-slug.js";
import { configFloorViolations } from "../src/policy-resolve.js";

test("ledger entries chain by canonical hash from the genesis prev hash", async () => {
  const first = await runTest(buildLedgerEntry({ kind: "receipt", msn_id: "MSN-0001", git_head: "h", payload: { verify_status: "passed" }, prev_entry_hash: genesisPrevHash(), issued_at: "2026-01-01T00:00:00Z" }));
  const second = await runTest(buildLedgerEntry({ kind: "break_glass", msn_id: "MSN-0001", git_head: "h", payload: { reason_sha256: "x", error_code: "E" }, prev_entry_hash: entryHash(first), issued_at: "2026-01-01T00:00:01Z" }));
  assert.equal(second.prev_entry_hash, entryHash(first));
  assert.equal(first.payload_sha256.length, 64);
});

test("dependency slugs and refs are canonical and safe", async () => {
  assert.equal(await runTest(depsSlug("git@github.com:Jeger-AI/OpenGantry.git")), "github-com-jeger-ai-opengantry");
  assert.equal(await runTest(depsRefForRepo("github.com/jeger-ai/opengantry")), "refs/gxt/deps/github-com-jeger-ai-opengantry");
  assert.equal(await runTest(gitUrlForRepo("github.com/jeger-ai/opengantry")), "https://github.com/jeger-ai/opengantry.git");
  await assert.rejects(runTest(gitUrlForRepo("https://evil.example/x;rm -rf /")), /unsafe repository identifier/);
});

test("policy floor: the org floor may only tighten the local config", () => {
  assert.deepEqual(configFloorViolations({ planner_signature: "off" }, { planner_signature: "require" }), []);
  assert.match(configFloorViolations({ planner_signature: "require" }, { planner_signature: "off" })[0] ?? "", /planner_signature floor require > local off/);
});

test("export envelope 2.0 carries the canonical run record; a 1.x receipt envelope is refused", async () => {
  const record: RunRecord = { schema: RUN_RECORD_SCHEMA, kind: "verify", msn_id: "MSN-0001", mission_path: "m.yaml", head: "h", tree: "t", law_sha256: "l", checks: [{ name: "gate", command: "true", exit: 0, duration_ms: 1, output_sha256: "0" }], status: "PASS", issued_at: "2026-01-01T00:00:00Z" };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "og-envelope-"));
  const text = fs.readFileSync(await runTest(writeExportEnvelope(dir, record, "envelope.json", false), PlatformLive), "utf8");
  assert.equal((JSON.parse(text) as { envelope_schema_version: string }).envelope_schema_version, "2.0.0");
  assert.deepEqual(await runTest(readExportEnvelope(text)), record);
  for (const checks of [[], [{ ...record.checks[0]!, exit: 1 }], [{ ...record.checks[0]!, exit: null }]]) {
    const failed = JSON.stringify({ envelope_schema_version: "2.0.0", payload_b64: Buffer.from(JSON.stringify({ ...record, checks })).toString("base64") });
    await assert.rejects(runTest(readExportEnvelope(failed)), /not a passing/);
  }
  await assert.rejects(runTest(readExportEnvelope(JSON.stringify({ envelope_schema_version: "1.0.0", payload_b64: "" }))), /envelope_schema_version 1\.0\.0 is not 2\.0\.0/);
});

test("ledger CAS backoff (A3.1): 8 attempts; the delay before retry n is min(50·2ⁿ, 400) ms plus 0-24 ms, as 4.x's sleepJitter", async () => {
  for (let run = 0; run < 25; run++) {
    const slept: number[] = [];
    let attempts = 0;
    const lose = Effect.suspend(() => {
      attempts++;
      return Effect.fail("lost" as const);
    });
    const recorded = Effect.clockWith((live) =>
      lose.pipe(
        Effect.retry(ledgerCasBackoff),
        Effect.flip,
        Effect.provideService(Clock.Clock, {
          currentTimeMillisUnsafe: () => live.currentTimeMillisUnsafe(),
          currentTimeMillis: live.currentTimeMillis,
          currentTimeNanosUnsafe: () => live.currentTimeNanosUnsafe(),
          currentTimeNanos: live.currentTimeNanos,
          monotonicTimeNanosUnsafe: () => live.monotonicTimeNanosUnsafe(),
          monotonicTimeNanos: live.monotonicTimeNanos,
          sleep: (d) => Effect.sync(() => void slept.push(Duration.toMillis(d))),
        }),
      ),
    );
    assert.equal(await runTest(recorded), "lost");
    assert.equal(attempts, 8);
    assert.equal(slept.length, 7);
    slept.forEach((ms, n) => {
      const base = Math.min(50 * 2 ** n, 400);
      assert.ok(Number.isInteger(ms) && ms >= base && ms <= base + 24, `retry ${String(n)}: ${String(ms)} ms outside [${String(base)}, ${String(base + 24)}]`);
    });
  }
});
