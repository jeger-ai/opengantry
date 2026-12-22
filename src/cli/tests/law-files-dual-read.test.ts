import { runBridgeSync } from "#core/run-bridge.js";
import { bridgePlatform } from "#git/bridge-platform.js";
import type { Effect } from "effect";
import type { Platform } from "#git/services.js";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { LAW_FILES, lawFileToYaml } from "#core/law-file.js";
import type { Manifest } from "#core/manifest.js";
import { loadPolicyPointer } from "#plane/policy-resolve.js";
import { runTest } from "#core/testing/run-test.js";
import { PlatformLive } from "#git/platform.js";
import { loadManifest, manifestExists } from "#missions/manifest.js";
import { loadGxtConfig } from "#missions/gxt-config.js";
import { loadTrustedAutomationRules } from "#missions/trusted-automation.js";
import { loadArchitecturePointer } from "#missions/arch/external/architecture-pointer.js";
import { lawFileRelAt, readLawFileAt, readLawFileAtEffect, writeLawFileYaml } from "#git/repo-text.js";
import { runLawFileFormDoctorChecks } from "../doctor/law-file-doctor.js";
import { migratedManifest } from "../commands/migrate.js";

const sync = <A, E>(effect: Effect.Effect<A, E, Platform>): A => runBridgeSync(effect, bridgePlatform());

const M = LAW_FILES.manifest;
const manifest: Manifest = {
  schema_version: "0.5.0",
  skills: { ui: { trust_threshold: "Tier-1", tmvc_roots: ["src/ui/"], forbidden_zones: [".gitagent/"] } },
  path_risks: {},
  risk_keywords: [],
  perimeter_protected: ["**/.gxt-skill.yaml", M.json, ".gitagent/planner/RULES.md"],
};
const config = {
  ledger: { mode: "local" as const, signature: "off" as const },
  trusted_automation: {
    rules: [{ id: "bots", allowed_actors: ["bot@example.com"], allowed_paths: [".github/workflows/**"], allowed_structural_changes: ["workflow_version_pin"], max_net_loc: 5 }],
  },
};
const pointer = { schema_version: "0.1.0", kind: "file", location: "docs/ARCHITECTURE.md", read_hint: "Read it." };
const policy = { schema_version: "1.0.0", source: { kind: "git", url: "", ref: "refs/heads/main" }, bundle_path: "ORG-POLICY.yaml", pinned_commit: "", bundle_sha256: "" };

function repo(files: Record<string, string>): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "og-law-files-"));
  for (const [rel, body] of Object.entries(files)) {
    const abs = path.join(root, ...rel.split("/"));
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, body, "utf8");
  }
  return root;
}

test("every loader reads the 3.x JSON form and doctor names its migrate verb; the YAML form wins", async () => {
  const legacy = repo({
    [M.json]: JSON.stringify(manifest),
    [LAW_FILES.config.json]: JSON.stringify(config),
    [LAW_FILES["architecture-pointer"].json]: JSON.stringify(pointer),
    [LAW_FILES["policy-pointer"].json]: JSON.stringify(policy),
  });
  assert.equal(lawFileRelAt(legacy, "manifest"), M.json);
  assert.deepEqual(loadManifest(legacy), manifest);
  assert.deepEqual(loadGxtConfig(legacy), config);
  assert.equal(runBridgeSync(loadTrustedAutomationRules(legacy), bridgePlatform()).length, 1);
  assert.equal(sync(loadArchitecturePointer(legacy)).kind, "file");
  assert.equal(lawFileRelAt(legacy, "architecture-pointer"), LAW_FILES["architecture-pointer"].json);
  assert.equal((await runTest(loadPolicyPointer(legacy), PlatformLive)).kind, "scaffold");
  const warned = (await runTest(runLawFileFormDoctorChecks(legacy), PlatformLive)).map((l) => l.message.split("run gantry migrate ")[1]?.split(" ")[0]);
  assert.deepEqual(warned, ["manifest", "config", "architecture-pointer", "policy-pointer"]);

  const current = repo({});
  runBridgeSync(writeLawFileYaml(current, "manifest", manifest), bridgePlatform());
  runBridgeSync(writeLawFileYaml(current, "config", config), bridgePlatform());
  runBridgeSync(writeLawFileYaml(current, "architecture-pointer", pointer), bridgePlatform());
  runBridgeSync(writeLawFileYaml(current, "policy-pointer", policy), bridgePlatform());
  assert.equal(lawFileRelAt(current, "manifest"), M.yaml);
  assert.deepEqual(loadManifest(current), manifest);
  assert.deepEqual(loadGxtConfig(current), config);
  assert.equal(runBridgeSync(loadTrustedAutomationRules(current), bridgePlatform())[0]?.id, "bots");
  assert.deepEqual(sync(loadArchitecturePointer(current)), pointer);
  assert.equal((await runTest(loadPolicyPointer(current), PlatformLive)).kind, "scaffold");
  assert.equal(lawFileRelAt(current, "policy-pointer"), LAW_FILES["policy-pointer"].yaml);
  assert.deepEqual(await runTest(runLawFileFormDoctorChecks(current), PlatformLive), []);
});

test("absent files: the loaders name the YAML form; both forms present and different fail closed everywhere", async () => {
  const none = repo({});
  assert.equal(manifestExists(none), false);
  assert.equal(lawFileRelAt(none, "manifest"), M.yaml);
  assert.throws(() => loadManifest(none), /missing \.gitagent\/foreman\/MANIFEST\.yaml/);
  assert.deepEqual(loadGxtConfig(none), {});
  assert.throws(() => sync(loadArchitecturePointer(none)), /ARCHITECTURE\.pointer\.yaml missing/);
  assert.equal((await runTest(loadPolicyPointer(none), PlatformLive)).kind, "absent");
  assert.equal(lawFileRelAt(none, "policy-pointer"), LAW_FILES["policy-pointer"].yaml);

  const both = repo({
    [M.json]: JSON.stringify({ ...manifest, risk_keywords: ["delete"] }),
    [M.yaml]: lawFileToYaml(M, manifest),
    [LAW_FILES.config.json]: JSON.stringify({ ledger: { mode: "off" } }),
    [LAW_FILES.config.yaml]: lawFileToYaml(LAW_FILES.config, config),
    [LAW_FILES["architecture-pointer"].json]: JSON.stringify({ ...pointer, kind: "unset", location: "" }),
    [LAW_FILES["architecture-pointer"].yaml]: lawFileToYaml(LAW_FILES["architecture-pointer"], pointer),
    [LAW_FILES["policy-pointer"].json]: JSON.stringify({ ...policy, bundle_path: "OTHER.yaml" }),
    [LAW_FILES["policy-pointer"].yaml]: lawFileToYaml(LAW_FILES["policy-pointer"], policy),
  });
  for (const load of [() => loadManifest(both), () => loadGxtConfig(both), () => runBridgeSync(loadTrustedAutomationRules(both), bridgePlatform()), () => sync(loadArchitecturePointer(both))]) {
    assert.throws(load, /GXT_LAW_FILE_AMBIGUOUS|both exist and differ/);
  }
  await assert.rejects(runTest(loadPolicyPointer(both), PlatformLive), /GXT_LAW_FILE_AMBIGUOUS|both exist and differ/);
});

test("a broken YAML form names the file it read", async () => {
  const broken = repo({
    [LAW_FILES.config.yaml]: "trusted_automation: [\n",
    [LAW_FILES["architecture-pointer"].yaml]: "kind: [\n",
    [LAW_FILES["policy-pointer"].yaml]: "source: [\n",
  });
  assert.throws(() => runBridgeSync(loadTrustedAutomationRules(broken), bridgePlatform()), /invalid YAML in \.gitagent\/config\.yaml/);
  assert.throws(() => sync(loadArchitecturePointer(broken)), /ARCHITECTURE\.pointer\.yaml is not valid YAML/);
  await assert.rejects(runTest(loadPolicyPointer(broken), PlatformLive), /POLICY\.pointer\.yaml is not valid YAML/);
});

test("migratedManifest: the YAML path joins perimeter_protected next to the JSON one, once", () => {
  const first = migratedManifest(manifest);
  assert.deepEqual(first.changes, [`perimeter_protected now lists ${M.yaml}`]);
  assert.deepEqual(first.doc.perimeter_protected, ["**/.gxt-skill.yaml", M.yaml, M.json, ".gitagent/planner/RULES.md"]);
  assert.deepEqual(migratedManifest(first.doc).changes, []);
  assert.deepEqual(migratedManifest({ ...manifest, perimeter_protected: undefined }).changes, []);
});

test("readLawFileAtEffect reads what readLawFileAt reads: absent, the JSON form, the YAML form, both equal (MSN-0447)", async () => {
  const cases = [
    repo({}),
    repo({ [LAW_FILES["policy-pointer"].json]: JSON.stringify(policy) }),
    repo({ [LAW_FILES["policy-pointer"].yaml]: lawFileToYaml(LAW_FILES["policy-pointer"], policy) }),
    repo({ [LAW_FILES["policy-pointer"].json]: JSON.stringify(policy), [LAW_FILES["policy-pointer"].yaml]: lawFileToYaml(LAW_FILES["policy-pointer"], policy) }),
  ];
  for (const root of cases) assert.deepEqual(await runTest(readLawFileAtEffect(root, "policy-pointer"), PlatformLive), readLawFileAt(root, "policy-pointer"));
});
