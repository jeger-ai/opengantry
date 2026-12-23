import { runTest } from "#core/testing/run-test.js";
import { PlatformLive } from "#git/platform.js";
import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import fs from "node:fs";
import os from "node:os";
import { getRepoRoot } from "../test-git.js";
import { assertMissionGatePresent, parseMissionFile, extractMsnIdFromMissionPath } from "#missions/mission/parser.js";
import { isMarkdownTableSeparatorRow, parseMarkdownMission } from "#missions/mission/formatter.js";

test("parseMarkdownMission: Success alias maps substring", () => {
  const body = `# Mission: MSN-0001

## 3. Deterministic gate

**Command:** \`echo X\`
**Success:** output contains X
`;
  const p = parseMarkdownMission("/tmp/m.md", body);
  assert.equal(p.gate?.command, "echo X");
  assert.equal(p.gate?.successSubstring, "output contains X");
});


test("isMarkdownTableSeparatorRow: dash cells vs data containing ---", () => {
  assert.equal(isMarkdownTableSeparatorRow("| --- | :--- |------|"), true);
  assert.equal(isMarkdownTableSeparatorRow("| 1 | foo---bar | 2 | PASS |"), false);
});


test("parseMarkdownMission: trace quote may contain --- without dropping row", () => {
  const body = `## 4. Verification trace

| DoD # | Trace quote (from EXECUTOR_LOG) | Line or timestamp | Status |
|-------|-------------------------------|-------------------|--------|
| 1 | marker---end | 2 | PASS |
`;
  const m = parseMarkdownMission("x.md", body);
  assert.equal(m.traceRows.length, 1);
  assert.equal(m.traceRows[0]?.traceQuote, "marker---end");
});


test("extractMsnIdFromMissionPath: YAML frontmatter on markdown", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "og-msn-ex-"));
  const p = path.join(dir, "m.md");
  fs.writeFileSync(p, "---\nmsn_id: MSN-0888\n---\n# body\n", "utf8");
  assert.equal(await runTest(extractMsnIdFromMissionPath(p), PlatformLive), "MSN-0888");
});


test("extractMsnIdFromMissionPath: line-start bracket id", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "og-msn-ex-"));
  const p = path.join(dir, "m.md");
  fs.writeFileSync(p, "[MSN-0777] Title line\nrest\n", "utf8");
  assert.equal(await runTest(extractMsnIdFromMissionPath(p), PlatformLive), "MSN-0777");
});


test("parseMissionFile: YAML mission with msnId only", async () => {
  const ogRoot = getRepoRoot();
  const dest = fs.mkdtempSync(path.join(os.tmpdir(), "og-msnid-"));
  fs.mkdirSync(path.join(dest, ".gitagent", "foreman"), { recursive: true });
  fs.mkdirSync(path.join(dest, ".gitagent", "planner"), { recursive: true });
  fs.mkdirSync(path.join(dest, ".gitagent", "missions"), { recursive: true });
  fs.copyFileSync(
    path.join(ogRoot, ".gitagent", "planner", "MISSION.schema.yaml"),
    path.join(dest, ".gitagent", "planner", "MISSION.schema.yaml"),
  );
  const missionYaml = `msnId: MSN-0555
skill_key: ui
gate_command: "echo OK"
gate_success_substring: "OK"
trace_rows: []
`;
  fs.writeFileSync(path.join(dest, ".gitagent", "missions", "id.yaml"), missionYaml, "utf8");
  const parsed = await runTest(parseMissionFile(dest, ".gitagent/missions/id.yaml"), PlatformLive);
  assert.equal(parsed.msnId, "MSN-0555");
});

function writeGateAdapterFixture(
  adapterLine: string,
  gateCommand = "npx tsc --pretty false",
): string {
  const ogRoot = getRepoRoot();
  const dest = fs.mkdtempSync(path.join(os.tmpdir(), "og-gate-adapter-"));
  fs.mkdirSync(path.join(dest, ".gitagent", "planner"), { recursive: true });
  fs.mkdirSync(path.join(dest, ".gitagent", "missions"), { recursive: true });
  fs.copyFileSync(
    path.join(ogRoot, ".gitagent", "planner", "MISSION.schema.yaml"),
    path.join(dest, ".gitagent", "planner", "MISSION.schema.yaml"),
  );
  fs.writeFileSync(
    path.join(dest, ".gitagent", "missions", "ga.yaml"),
    `msn_id: MSN-0556\nskill_key: ui\ngate_command: ${JSON.stringify(gateCommand)}\n${adapterLine}trace_rows: []\n`,
    "utf8",
  );
  return dest;
}

test("parseMissionFile: gate_adapter parsed into GateSpec.adapter", async () => {
  const dest = writeGateAdapterFixture("gate_adapter: tsc\n");
  const parsed = await runTest(parseMissionFile(dest, ".gitagent/missions/ga.yaml"), PlatformLive);
  assert.equal(parsed.gate?.adapter, "tsc");
});

test("parseMissionFile: gate_adapter defaults to generic when omitted", async () => {
  const dest = writeGateAdapterFixture("");
  const parsed = await runTest(parseMissionFile(dest, ".gitagent/missions/ga.yaml"), PlatformLive);
  assert.equal(parsed.gate?.adapter, "generic");
});

test("parseMissionFile: unknown gate_adapter rejected by schema", async () => {
  const dest = writeGateAdapterFixture("gate_adapter: jest\n");
  await assert.rejects(async () => runTest(parseMissionFile(dest, ".gitagent/missions/ga.yaml"), PlatformLive), /gate_adapter|enum|schema/i);
});

test("assertMissionGatePresent: tsc + && fails closed before spawn", async () => {
  const dest = writeGateAdapterFixture("gate_adapter: tsc\n", "npx tsc --noEmit && npm run lint:json");
  const parsed = await runTest(parseMissionFile(dest, ".gitagent/missions/ga.yaml"), PlatformLive);
  await assert.rejects(async () => runTest(assertMissionGatePresent(parsed), PlatformLive), /GATE_ADAPTER_COMPOUND_COMMAND/);
});

test("assertMissionGatePresent: generic + && is allowed", async () => {
  const dest = writeGateAdapterFixture("", "npm run build && npm test");
  const parsed = await runTest(parseMissionFile(dest, ".gitagent/missions/ga.yaml"), PlatformLive);
  await assert.doesNotReject(async () => runTest(assertMissionGatePresent(parsed), PlatformLive));
});

test("assertMissionGatePresent: eslint piped json is allowed", async () => {
  const dest = writeGateAdapterFixture("gate_adapter: eslint\n", "eslint --format json | tee out.json");
  const parsed = await runTest(parseMissionFile(dest, ".gitagent/missions/ga.yaml"), PlatformLive);
  await assert.doesNotReject(async () => runTest(assertMissionGatePresent(parsed), PlatformLive));
});

