import { runTest } from "#core/testing/run-test.js";
import { PlatformLive } from "#git/platform.js";
import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import fs from "node:fs";
import os from "node:os";
import { triageIntent } from "#missions/triage-logic.js";
import { RUNNER_CONFIG } from "#core/runner-config.js";
import { pathRiskTier } from "#missions/tmvc-path.js";
import { getRepoRoot } from "./test-git.js";
import { loadManifestEffect } from "#missions/manifest.js";
import { writeManifest, writeFixtureAdr } from "./test-fixtures.js";

test("triage: risk_keyword triggers escalation", async () => {
  const dest = fs.mkdtempSync(path.join(os.tmpdir(), "og-triage-risk-"));
  writeManifest(
    dest,
    {
      "ui": { trust_threshold: "Tier-1", tmvc_roots: [], forbidden_zones: [] },
    },
    {},
    ["refactor"],
  );
  const m = await runTest(loadManifestEffect(dest), PlatformLive);
  const r = await runTest(triageIntent(dest, "refactor ui", m), PlatformLive);
  assert.equal(r.action, "LEGISLATIVE_ESCALATION");
});


test("triage: optional ADR hints when match_terms overlap intent", async () => {
  const dest = fs.mkdtempSync(path.join(os.tmpdir(), "og-triage-adr-"));
  writeManifest(dest, {
    "ui": { trust_threshold: "Tier-1", tmvc_roots: [], forbidden_zones: [] },
  });
  writeFixtureAdr(dest, "ADR-TST-HINT", ["example"]);
  const m = await runTest(loadManifestEffect(dest), PlatformLive);
  const r = await runTest(triageIntent(dest, "ui tweak example widget", m), PlatformLive);
  assert.equal(r.action, "DIRECT_EXECUTION");
  assert.equal(r.confidence, 1);
  assert.ok(r.match_reasons.length > 0);
  assert.ok(r.adr_hints?.length, "expected adr_hints");
  assert.ok(r.adr_hints?.some((h) => h.id === "ADR-TST-HINT"), "expected fixture ADR hint");
});


test("triage: the manifest gantry init writes escalates an intent that names a test-runner config file (A6.6b)", async () => {
  const dest = fs.mkdtempSync(path.join(os.tmpdir(), "og-triage-runner-"));
  fs.mkdirSync(path.join(dest, ".gitagent", "foreman"), { recursive: true });
  fs.copyFileSync(path.join(getRepoRoot(), "templates/.gitagent/foreman/MANIFEST.yaml"), path.join(dest, ".gitagent/foreman/MANIFEST.yaml"));
  const m = await runTest(loadManifestEffect(dest), PlatformLive);
  assert.deepEqual(Object.keys(m.path_risks).filter((k) => k.includes("*")), [...RUNNER_CONFIG], "the template lists core's RUNNER_CONFIG");
  const triage = (intent: string) => runTest(triageIntent(dest, intent, m), PlatformLive);
  for (const named of ["tests/conftest.py", "conftest.py.", "`pkg/a/Pyproject.toml`", "**vitest.config.ts**", "(./jest.config.mjs)", "tests/conftest.py:12:3", "app/.mocharc.json,"]) {
    const r = await triage(`ui: adjust ${named} for the button`);
    assert.deepEqual([r.action, r.risk_tier], ["LEGISLATIVE_ESCALATION", "Tier-3"], named);
    assert.match(r.reason, /path_risks: \*\*\//, named);
  }
  for (const other of ["src/components/button.ts", "docs/pytest.ini.md", "myconftest.py", "vitest.config"]) {
    assert.equal((await triage(`ui: adjust ${other}`)).action, "DIRECT_EXECUTION", other);
  }
});

test("path risks: a glob covers a path at any depth and the higher tier of prefix and glob counts", async () => {
  const dest = fs.mkdtempSync(path.join(os.tmpdir(), "og-path-risk-glob-"));
  writeManifest(dest, { ui: { trust_threshold: "Tier-1", tmvc_roots: [], forbidden_zones: [] } }, { "src/": "Tier-2", "src/auth/": "Tier-3", "tests/": "Tier-1", "**/conftest.py": "Tier-3", "**/*.md": "Tier-1" });
  const m = await runTest(loadManifestEffect(dest), PlatformLive);
  const tiers = ["conftest.py", "tests/unit/conftest.py", "tests/unit/test_a.py", "src/a.ts", "src/README.md", "src/auth/README.md", "README.md", "other.txt"].map((p) => pathRiskTier(m, p));
  assert.deepEqual(tiers, ["Tier-3", "Tier-3", "Tier-1", "Tier-2", "Tier-2", "Tier-3", "Tier-1", "unlisted"]);
});
