import test from "node:test";
import assert from "node:assert/strict";
import { formatSchemaProblems, missionSchema, orgPolicySchema, schemaProblems } from "../src/schemas/index.js";

const mission = { msn_id: "MSN-0001", skill_key: "ui", gate_command: "npm test", trace_rows: [] };

test("mission schema: minimal mission passes; unknown keys, bad ids and missing cross-field digests fail", () => {
  assert.equal(schemaProblems(missionSchema, mission) === null, true);
  assert.equal(schemaProblems(missionSchema, { ...mission, msnId: "MSN-0002", msn_id: undefined }) === null, true);
  assert.equal(schemaProblems(missionSchema, { skill_key: "ui", gate_command: "x" }) === null, false);
  assert.equal(schemaProblems(missionSchema, { ...mission, extra: 1 }) === null, false);
  assert.equal(schemaProblems(missionSchema, { ...mission, msn_id: "MSN-1" }) === null, false);
  assert.equal(schemaProblems(missionSchema, { ...mission, contract: { tmvc_roots: ["src/"] } }) === null, false);
  assert.equal(schemaProblems(missionSchema, { ...mission, contract: { tmvc_roots: ["src/"] }, contract_sha256: "a".repeat(64) }) === null, true);
  const row = { finding_id: "abcdef123456", kind: "adr_conflict", question: "q", hypothesis: "h", operator_answer: "a" };
  assert.equal(schemaProblems(missionSchema, { ...mission, interrogation: [row] }) === null, false);
  assert.equal(schemaProblems(missionSchema, { ...mission, interrogation: [row], interrogation_sha256: "b".repeat(64) }) === null, true);
  const bad = schemaProblems(missionSchema, { ...mission, trace_rows: [{ dod_id: "1", trace_quote: "q", anchor: "1", status: "maybe" }] });
  assert.equal(bad === null, false);
  if (bad !== null) assert.match(formatSchemaProblems(bad), /^\/trace_rows\/0\/status: /);
});

test("org policy schema: required keys, enums and strict objects", () => {
  const ok = { schema_version: "1.0.0", org_id: "o", policy_id: "p", version: "1", config_floor: { planner_signature: "require" } };
  assert.equal(schemaProblems(orgPolicySchema, ok) === null, true);
  assert.equal(schemaProblems(orgPolicySchema, { ...ok, schema_version: "2.0.0" }) === null, false);
  assert.equal(schemaProblems(orgPolicySchema, { ...ok, config_floor: { planner_signature: "maybe" } }) === null, false);
  assert.equal(schemaProblems(orgPolicySchema, { ...ok, mandatory_gates: [{ id: "g", command: "c", adapter: "tsc" }] }) === null, true);
});

