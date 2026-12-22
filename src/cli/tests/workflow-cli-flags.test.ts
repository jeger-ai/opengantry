import { PlatformLive } from "#git/platform.js";
import { runTest } from "#core/testing/run-test.js";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { mapLegislateCliOptions, verifyOptionsFromCli } from "../flows/cli-options.js";

test("mapLegislateCliOptions forwards --path as paths, with the intent", async () => {
  const mapped = await runTest(mapLegislateCliOptions({ msn: "MSN-0101", path: ["src/cli/foo.ts", "src/cli/bar.ts"] }, "ship gate"), PlatformLive);
  assert.deepEqual(mapped.paths, ["src/cli/foo.ts", "src/cli/bar.ts"]);
  assert.equal(mapped.intent, "ship gate");
});

test("mapLegislateCliOptions reads --interrogation-file JSON", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "og-legislate-flag-"));
  const answersPath = path.join(dir, "answers.json");
  fs.writeFileSync(
    answersPath,
    JSON.stringify([
      {
        finding_id: "abc",
        kind: "missing_test_criteria",
        question: "q",
        hypothesis: "h",
        operator_answer: "ok",
      },
    ]),
    "utf8",
  );
  const mapped = await runTest(mapLegislateCliOptions(
    { msn: "MSN-0102", interrogationFile: answersPath },
    "intent",
  ), PlatformLive);
  assert.equal(mapped.interrogation?.source, "operator_file");
  assert.equal(mapped.interrogation?.rows.length, 1);
});

test("verifyOptionsFromCli: requireInterrogation is false when unset (not undefined)", () => {
  const prev = process.env.GANTRY_REQUIRE_INTERROGATION;
  delete process.env.GANTRY_REQUIRE_INTERROGATION;
  try {
    const opts = verifyOptionsFromCli({});
    assert.equal(opts.requireInterrogation, false);
    const explicitOff = verifyOptionsFromCli({ requireInterrogation: false, ci: false });
    assert.equal(explicitOff.requireInterrogation, false);
    const ciOn = verifyOptionsFromCli({ ci: true });
    assert.equal(ciOn.requireInterrogation, true);
  } finally {
    if (prev === undefined) delete process.env.GANTRY_REQUIRE_INTERROGATION;
    else process.env.GANTRY_REQUIRE_INTERROGATION = prev;
  }
});

test("verifyOptionsFromCli: --format text is human output and sarif is kept", () => {
  assert.equal(verifyOptionsFromCli({ format: "text" }).format, undefined);
  assert.equal(verifyOptionsFromCli({ format: "sarif" }).format, "sarif");
  assert.equal(verifyOptionsFromCli({ format: "junit" }).format, "junit");
  assert.throws(() => verifyOptionsFromCli({ format: "html" }), /--format must be text, json, sarif, or junit/);
});
