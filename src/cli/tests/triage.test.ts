import { runTest } from "#core/testing/run-test.js";
import { PlatformLive } from "#git/platform.js";
import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import fs from "node:fs";
import os from "node:os";
import { triageIntent } from "#missions/triage-logic.js";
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

