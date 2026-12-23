// MSN-0435: the generated JSON Schema of every Effect-ported schema states the string rules its decoder holds. The S2.4
// mutations (a key dropped, a value retyped, an unknown key) never break a string's content, so they could not see that
// effect dropped every pattern without the `u` flag and wrote a minimum of 8 as 4. Here each string value of each corpus
// document the decoder accepts becomes "!bad", which breaks every pattern, enum and minimum above 4 these schemas state,
// and the decoder and the JSON Schema must agree. EFFECT_SCHEMAS grows with each port, so each port is covered.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { Exit, Schema } from "effect";
import { missionSchema } from "../src/schemas/mission-schema.js";
import { EFFECT_SCHEMAS, JSON_SCHEMA_FILES, corpusBases, jsonSchemaValidators, zodVerdict } from "./schema-corpus.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
const { bases: all } = corpusBases(ROOT);
const validators = jsonSchemaValidators(ROOT);
const BROKEN = "!bad";

/** The path of every string value in `value`, in document order. */
function stringPaths(value: unknown, at: (string | number)[] = []): (string | number)[][] {
  if (typeof value === "string") return [at];
  if (Array.isArray(value)) return value.flatMap((v, i) => stringPaths(v, [...at, i]));
  if (value !== null && typeof value === "object") return Object.entries(value).flatMap(([k, v]) => stringPaths(v, [...at, k]));
  return [];
}

function withString(value: unknown, at: readonly (string | number)[], text: string): unknown {
  const copy = structuredClone(value) as Record<string | number, unknown>;
  let parent = copy;
  for (const k of at.slice(0, -1)) parent = parent[k] as Record<string | number, unknown>;
  parent[at[at.length - 1]!] = text;
  return copy;
}

test("EFFECT_SCHEMAS names at least the S2.5a ports", () => {
  assert.ok(EFFECT_SCHEMAS.includes("mission") && EFFECT_SCHEMAS.includes("org-policy"));
});

for (const schema of EFFECT_SCHEMAS) {
  const validate = validators[schema];
  if (validate === undefined) continue;
  test(`${schema}: ${JSON_SCHEMA_FILES[schema]} agrees with the decoder on every broken string value`, () => {
    const accepted = all.filter((b) => b.schema === schema && zodVerdict(schema, b.value).ok);
    assert.ok(accepted.length > 0, "the corpus has an accepted document");
    const differ = new Set<string>();
    for (const base of accepted) {
      for (const at of stringPaths(base.value)) {
        const value = withString(base.value, at, BROKEN);
        if (zodVerdict(schema, value).ok !== validate(value)) differ.add(at.map((k) => (typeof k === "number" ? "[]" : k)).join("/"));
      }
    }
    assert.deepEqual([...differ].sort(), [], "fields whose JSON Schema and decoder disagree on a broken string");
  });
}

test("numbers: the generated files hold the limits of the decoder, and infinity is no number of days (MSN-0506)", () => {
  const files = ["templates/.gitagent/planner/MISSION.schema.yaml", "schemas/admission/admission-advisory.v1.schema.json", "schemas/admission/admission-policy.v1.schema.json"];
  for (const file of files) assert.doesNotMatch(readFileSync(path.join(ROOT, file), "utf8"), /Infinity|NaN/, file);
  const age = (max_age_days: unknown): boolean => {
    const mission = { msn_id: "MSN-0001", skill_key: "app", gate_command: "true", trace_rows: [], depends_on: [{ repo: "https://example.org/a.git", msn_id: "MSN-0002", require: { max_age_days } }] };
    return Exit.isSuccess(Schema.decodeUnknownExit(missionSchema)(mission, { onExcessProperty: "error" })) && validators.mission!(mission) === true;
  };
  assert.deepEqual([0.25, 30, 0, -1, Infinity, NaN, "30"].map(age), [true, true, false, false, false, false, false]);
});
