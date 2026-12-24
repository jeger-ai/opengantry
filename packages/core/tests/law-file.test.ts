import test from "node:test";
import assert from "node:assert/strict";
import { LAW_FILES, lawFileToYaml, selectLawFileSource, type LawFileId } from "../src/law-file.js";
import { parseManifestSource } from "../src/manifest.js";
import { parseGxtConfigSource, resolvePlannerSignatureTier } from "../src/config.js";
import { isRefusal } from "../src/refusal.js";
import { parseStrictYaml } from "../src/strict-yaml.js";

const manifest = {
  schema_version: "0.5.0",
  skills: { ui: { trust_threshold: "Tier-1", tmvc_roots: ["src/ui/"], forbidden_zones: [".gitagent/"] } },
  path_risks: { ".gitagent/": "Tier-3" },
  risk_keywords: ["delete"],
};

test("every law file: YAML first, the 3.x JSON as fallback, equal documents allowed, different fail closed", () => {
  for (const id of Object.keys(LAW_FILES) as LawFileId[]) {
    const file = LAW_FILES[id];
    const doc = { a: 1, b: ["x"] };
    const yaml = lawFileToYaml(file, doc);
    const json = `${JSON.stringify(doc, null, 2)}\n`;
    assert.equal(selectLawFileSource(file, null, null), null, id);
    assert.equal(selectLawFileSource(file, yaml, null)?.rel, file.yaml, id);
    assert.equal(selectLawFileSource(file, null, json)?.rel, file.json, id);
    assert.equal(selectLawFileSource(file, yaml, json)?.kind, "yaml", id);
    assert.throws(() => selectLawFileSource(file, yaml, JSON.stringify({ a: 2 })), new RegExp(`gantry migrate ${id}|both exist and differ`), id);
    const files: Record<string, string> = { [file.json]: json };
    assert.equal(selectLawFileSource(file, files[file.yaml] ?? null, files[file.json] ?? null)?.kind, "json", id);
    assert.ok(yaml.startsWith(`# ${file.purpose}\n`), id);
  }
});

test("the YAML form round-trips through the strict parser; strings stay strings", () => {
  const yaml = lawFileToYaml(LAW_FILES.manifest, manifest);
  assert.deepEqual(parseManifestSource({ rel: LAW_FILES.manifest.yaml, kind: "yaml", text: yaml }), manifest);
  assert.equal(lawFileToYaml(LAW_FILES.manifest, parseStrictYaml(yaml)), yaml);
  assert.deepEqual(parseStrictYaml("a: no\nb: 0.5.0\n"), { a: "no", b: "0.5.0" });
});

test("parseStrictYaml: aliases, duplicate keys and syntax errors throw", () => {
  assert.throws(() => parseStrictYaml("base: &b [a]\nx: *b\n"), /aliases/);
  assert.throws(() => parseStrictYaml("a: 1\na: 2\n"), /unique|duplicate/i);
  assert.throws(() => parseStrictYaml("a: [1\n"));
});

test("the config is strict: a broken file, an unknown key and an unknown value are refused, never read as off (MSN-0511)", () => {
  const config = { ledger: { mode: "local", signature: "off" } };
  const yaml = lawFileToYaml(LAW_FILES.config, config);
  assert.deepEqual(parseGxtConfigSource({ rel: LAW_FILES.config.yaml, kind: "yaml", text: yaml }), config);
  const read = (text: string) => parseGxtConfigSource({ rel: LAW_FILES.config.yaml, kind: "yaml", text });
  const refused = (text: string, why: RegExp) => assert.throws(() => read(text), (e: unknown) => isRefusal(e) && e.gxtCode === "GXT_PARSE_ERROR" && why.test(e.message), text);
  assert.throws(() => parseGxtConfigSource({ rel: LAW_FILES.config.json, kind: "json", text: "{ nope" }), /config\.json: /);
  refused("- not: an object\n", /must be a mapping/);
  refused("planner_signature: [\n", /config\.yaml: /);
  for (const value of ["required", "Require", "true", "on"]) refused(`planner_signature: ${value}\n`, /planner_signature must be off, warn, require/);
  refused("planer_signature: require\n", /unknown key planer_signature/);
  refused("ledger:\n  signatures: require\n", /unknown key ledger\.signatures/);
  refused("ledger.mode: local\n", /unknown key ledger\.mode/); // a dotted key is not the nested one
  refused("ledger:\n  mode: on\n", /ledger\.mode must be off, local/);
  refused("ledger: local\n", /ledger must be a mapping/);
  refused("flight_telemetry:\n  body_mode: hash-only\n", /flight_telemetry\.body_mode must be/);
  // Unset, and what 3.x and 4.x wrote and 5 ignores, still load.
  for (const text of ["", "ledger:\nplanner_signature:\n", "receipt_signature: whatever\ndefensive_profile:\n  enabled: false\n", "trusted_automation:\n  rules: []\n"]) assert.equal(resolvePlannerSignatureTier(read(text)), "off");
});
