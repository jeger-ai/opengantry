// MSN-0440 (#400 S2.8): the edge schemas outside core (the admission broker-args, host-args and host config, and the
// verify package's verifyInput) keep zod's verdicts and issue paths on Effect Schema. Each schema's seed and its
// mutants (the S2.4 corpus generator, packages/core/tests/schema-corpus.ts) were decoded with zod once, before the port,
// into fixtures/edge-schemas/zod-verdicts.json; a frozen verdict changes only on purpose, with a CHANGELOG line.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { Schema } from "effect";
import { schemaProblems } from "#core/schemas/issues.js";
import { brokerArgsSchemas } from "#missions/admission/dispatch.js";
import { hostArgsSchemas } from "#missions/admission/host-dispatch.js";
import { hostConfigSchema } from "#missions/admission/host-config.js";
import { verifyInput } from "#verify/run.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const DIR = path.join(ROOT, "src/cli/tests/fixtures/edge-schemas");
const SCHEMAS: Record<string, Schema.ConstraintDecoder<unknown>> = {
  "verify-input": verifyInput,
  "host-config": hostConfigSchema,
  "host-args-publish": hostArgsSchemas["git.publish"],
  "host-args-pull": hostArgsSchemas["delivery.mutate"],
  "broker-args-write": brokerArgsSchemas["workspace.write"],
  "broker-args-spawn": brokerArgsSchemas["process.spawn"],
};

// The corpus generator is a core test module; it is built to dist/, outside this project's sources.
const { mutants } = (await import(pathToFileURL(path.join(ROOT, "dist/packages/core/tests/schema-corpus.js")).href)) as {
  mutants: (base: { id: string; schema: string; value: unknown; sha256: string }) => { id: string; value: unknown }[];
};
const frozen = JSON.parse(fs.readFileSync(path.join(DIR, "zod-verdicts.json"), "utf8")) as Record<string, Record<string, { ok: boolean; paths: string[] }>>;

test("every edge schema has a seed and frozen verdicts, and nothing else is frozen", () => {
  assert.deepEqual(Object.keys(frozen).sort(), Object.keys(SCHEMAS).sort());
});

for (const [name, schema] of Object.entries(SCHEMAS)) {
  test(`${name}: the Effect Schema keeps every frozen zod verdict and issue path`, () => {
    const value = JSON.parse(fs.readFileSync(path.join(DIR, `${name}.seed.json`), "utf8")) as unknown;
    const cases = [{ id: `${name}:seed`, value }, ...mutants({ id: `${name}:seed`, schema: name, value, sha256: "" })];
    assert.deepEqual(cases.map((c) => c.id).sort(), Object.keys(frozen[name]!).sort(), "the cases are the frozen ones");
    const differ = cases.flatMap((c) => {
      const problems = schemaProblems(schema, c.value);
      const now = { ok: problems === null, paths: [...new Set((problems ?? []).map((p) => p.path.map((s) => `/${String(s)}`).join("")))].sort() };
      return JSON.stringify(now) === JSON.stringify(frozen[name]![c.id]) ? [] : [`${c.id}: zod ${JSON.stringify(frozen[name]![c.id])}, now ${JSON.stringify(now)}`];
    });
    assert.deepEqual(differ, []);
  });
}
