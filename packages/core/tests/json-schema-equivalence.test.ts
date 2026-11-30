// MSN-0421 (#400 S2.4, A2.6, A2.7b): the generated JSON Schema files give the frozen verdicts over the whole schema
// corpus, checked with ajv/dist/2020. The frozen verdicts are today's files', not zod's: today's files leave out the
// cross-field rules (an expired or over-long permit, a mission's interrogation without its digest), so they accept a
// few cases zod rejects. When S2.5 regenerates the files from Effect Schema, they must give the same verdicts.
import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { JSON_SCHEMA_FILES, SCHEMAS, corpusBases, frozenCases, jsonSchemaValidators, loadFrozen } from "./schema-corpus.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
const { bases: all } = corpusBases(ROOT);
const validators = jsonSchemaValidators(ROOT);

for (const schema of SCHEMAS) {
  const file = JSON_SCHEMA_FILES[schema];
  test(`${schema}: ${file ?? "no JSON Schema file"} gives the frozen verdicts`, () => {
    const frozen = loadFrozen(ROOT, schema);
    const { cases } = frozenCases(all, schema, frozen);
    assert.equal(cases.length, Object.keys(frozen.verdicts).length);
    const validate = validators[schema];
    if (validate === undefined) {
      assert.equal(file, null);
      assert.ok(cases.every((c) => frozen.verdicts[c.id].json === null));
      return;
    }
    const differ = cases.filter((c) => validate(c.value) !== frozen.verdicts[c.id].json).map((c) => c.id);
    assert.deepEqual(differ, []);
  });
}
