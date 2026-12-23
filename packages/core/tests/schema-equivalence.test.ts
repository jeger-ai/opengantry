// MSN-0421 (#400 S2.4, A2.6): today's decoders give the frozen verdicts and issue paths over the whole schema corpus.
// S2.5 ports each schema to Effect Schema and swaps its row in schema-corpus.ts; this test then holds the port to
// zod's verdicts. "Equivalent" is the same verdict and the same set of issue paths. zod is gone (S2.8b, MSN-0441), so the
// frozen files are the record: change a verdict only on purpose, by hand, with one ledger row in CHANGES-5.0.md.
import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { SCHEMAS, corpusBases, frozenCases, loadFrozen, zodVerdict } from "./schema-corpus.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
const { bases: all, noSchema } = corpusBases(ROOT);

for (const schema of SCHEMAS) {
  test(`${schema}: the frozen verdicts and issue paths hold`, () => {
    const frozen = loadFrozen(ROOT, schema);
    const { bases, cases } = frozenCases(all, schema, frozen);
    const now = Object.fromEntries(bases.map((b) => [b.id, b.sha256]));
    assert.deepEqual(now, frozen.bases, "a frozen corpus document changed or is gone; its verdicts were frozen in S2.4");
    assert.deepEqual(cases.map((c) => c.id).sort(), Object.keys(frozen.verdicts).sort(), "the cases are the frozen ones");
    const differ = cases.flatMap((c) => {
      const want = frozen.verdicts[c.id];
      const got = zodVerdict(schema, c.value);
      return got.ok === want.ok && JSON.stringify(got.paths) === JSON.stringify(want.paths) ? [] : [`${c.id}: ${JSON.stringify(got)} != ${JSON.stringify({ ok: want.ok, paths: want.paths })}`];
    });
    assert.deepEqual(differ, []);
    assert.ok(cases.some((c) => frozen.verdicts[c.id].ok) && cases.some((c) => !frozen.verdicts[c.id].ok), "accepted and rejected cases");
  });
}

test("A2.6: the frozen corpus is the whole corpus", () => {
  const frozenIds = new Set(SCHEMAS.flatMap((s) => Object.keys(loadFrozen(ROOT, s).bases)));
  const unfrozen = all.filter((b) => !frozenIds.has(b.id)).map((b) => b.id);
  // Missions keep being added; one added after the freeze was never decoded by zod in the harness and is not frozen.
  assert.deepEqual(unfrozen.filter((id) => !id.startsWith("mission:.gitagent/missions/")), [], "an admission file or seed has no frozen verdict");
  const runs = noSchema.filter((f) => f.startsWith(".gitagent/runs/"));
  assert.ok(runs.length > 0);
  assert.deepEqual(noSchema.filter((f) => !runs.includes(f)), ["test/conformance/admission/digests.json"], "only digests.json and the run records have no schema");
});
