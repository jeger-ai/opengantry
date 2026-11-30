#!/usr/bin/env node
// MSN-0421 (#400 S2.4, A2.6): freeze today's zod verdicts and issue paths, and today's JSON Schema verdicts, over the
// schema corpus (packages/core/tests/schema-corpus.ts) into packages/core/tests/fixtures/zod-verdicts/<schema>.json.
// Run after `npm run build`, once, and again only to change a frozen verdict on purpose (one CHANGES-5.0.md row each);
// it freezes every document present, so a mission added since is frozen too. The harnesses
// (schema-equivalence.test.ts, json-schema-equivalence.test.ts) check the files. S2.8b deletes this script with zod.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  FROZEN_DIR,
  SCHEMAS,
  corpusBases,
  coveringSet,
  jsonSchemaValidators,
  mutants,
  zodVerdict,
} from "../dist/packages/core/tests/schema-corpus.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const { bases } = corpusBases(root);
const covering = new Set(coveringSet(bases).map((b) => b.id));
const json = jsonSchemaValidators(root);
let total = 0;
for (const schema of SCHEMAS) {
  const own = bases.filter((b) => b.schema === schema);
  if (own.length === 0) throw new Error(`freeze-zod-verdicts: no document or seed for ${schema}`);
  const cases = own.flatMap((b) => [{ id: b.id, schema, value: b.value }, ...(covering.has(b.id) ? mutants(b) : [])]);
  const verdicts = Object.fromEntries(cases.map((c) => [c.id, { ...zodVerdict(schema, c.value), json: json[schema] ? json[schema](c.value) : null }]));
  const text = `${JSON.stringify({ bases: Object.fromEntries(own.map((b) => [b.id, b.sha256])), verdicts }, null, 1)}\n`;
  const file = path.join(root, FROZEN_DIR, `${schema}.json`);
  total += cases.length;
  fs.writeFileSync(file, text, "utf8");
}
console.log(`freeze-zod-verdicts: wrote ${total} cases over ${SCHEMAS.length} schemas to ${FROZEN_DIR}`);
