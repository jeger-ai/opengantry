// MSN-0414 (#400 S1.3, A1.6): every GXT_* code maps to a refusal with the same code and exit code.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { Cause, Data, Effect } from "effect";
import { GXT_ERROR, type GxtErrorCode } from "../src/error-codes.js";
import { EXIT_CODE } from "../src/exit-codes.js";
import { fromGantryUserError, isRefusal, MissionRefusal, refusal, REFUSAL_FAMILY } from "../src/refusal.js";
import { expectRefusal, runTest } from "../src/testing/run-test.js";
import { GantryUserError } from "../src/user-error.js";

const ROOT = fileURLToPath(new URL("../../../../", import.meta.url));
const CODES = Object.values(GXT_ERROR) as GxtErrorCode[];

test("every GXT_* code has a refusal family, and each refusal carries its code, message, hint and exit code", () => {
  assert.deepEqual(Object.keys(REFUSAL_FAMILY).sort(), [...CODES].sort());
  for (const code of CODES) {
    const r = refusal(code, `no: ${code}`, { hint: "do this", exitCode: EXIT_CODE.USAGE });
    assert.equal(r._tag, REFUSAL_FAMILY[code], code);
    assert.equal(r.gxtCode, code);
    assert.equal(r.message, `no: ${code}`);
    assert.equal(r.hint, "do this");
    assert.equal(r.exitCode, EXIT_CODE.USAGE);
    assert.ok(r instanceof Error, `${code} is an Error`);
    assert.ok(isRefusal(r), `${code} is a refusal`);
  }
});

test("a refusal without options exits FAILURE and has no hint, as GantryUserError does", () => {
  const r = refusal(GXT_ERROR.MISSION_UNSTAMPED, "unstamped");
  assert.ok(r instanceof MissionRefusal);
  assert.equal(r.exitCode, EXIT_CODE.FAILURE);
  assert.equal(new GantryUserError("MISSION_MISSING_MSN", "x").exitCode, r.exitCode);
  assert.equal("hint" in r, false);
});

test("fromGantryUserError keeps the GXT code, message, hint and exit code of every code and exit (A1.6)", () => {
  // Raw codes map through gxtCodeFromGantryUserError: a git-proof code, a mapped user code and an unmapped one.
  const raw: Array<[string, GxtErrorCode]> = [
    ...CODES.map((c): [string, GxtErrorCode] => [c, c]),
    ["NO_MSN_COMMITS", GXT_ERROR.MISSION_UNSTAMPED],
    ["MISSION_NOT_FOUND", GXT_ERROR.PARSE_ERROR],
    ["SOMETHING_UNMAPPED", GXT_ERROR.VERIFY_FAILED],
  ];
  for (const [code, gxt] of raw) {
    for (const exit of [EXIT_CODE.FAILURE, EXIT_CODE.USAGE, 3]) {
      const e = new GantryUserError(code, `m ${code}`, exit === 3 ? undefined : "h", exit);
      const r = fromGantryUserError(e);
      assert.equal(r.gxtCode, e.gxtCode, code);
      assert.equal(r.gxtCode, gxt, code);
      assert.equal(r.exitCode, e.exitCode, code);
      assert.equal(r.message, e.message);
      assert.equal(r.hint, e.hint);
      assert.equal(r._tag, REFUSAL_FAMILY[gxt]);
    }
  }
});

test("fromGantryUserError names a thrown GXT code that has no family yet instead of failing obscurely", () => {
  // GXT_VERIFY_NOT_GIT has a family since S3.2a (MSN-0448); the contract loader's code joins with S3.2c.
  assert.throws(() => fromGantryUserError(new GantryUserError("GXT_VERIFY_CONTRACT_NOT_AT_BASE", "x", undefined, 2)), /GXT_VERIFY_CONTRACT_NOT_AT_BASE has no refusal family/);
  assert.throws(() => fromGantryUserError(new GantryUserError("GXT_toString", "x")), /has no refusal family/);
});

test("isRefusal is false for a GantryUserError, a plain Error, another tagged error and a look-alike object", () => {
  class Other extends Data.TaggedError("MissionRefusal")<{ gxtCode: string }> {}
  for (const u of [new GantryUserError("X", "x"), new Error("x"), new Other({ gxtCode: "GXT_VERIFY_FAILED" }), { _tag: "MissionRefusal", gxtCode: "GXT_MISSION_UNSTAMPED" }, null]) {
    assert.equal(isRefusal(u), false);
  }
});

test("runTest resolves the value and rejects with the original refusal instance", async () => {
  assert.equal(await runTest(Effect.succeed(7)), 7);
  const r = refusal(GXT_ERROR.TRACE_MISSING, "no trace");
  await assert.rejects(runTest(Effect.fail(r)), (e) => e === r);
});

test("expectRefusal returns the refusal and fails on success, another code, a non-refusal failure and a defect", async () => {
  const r = refusal(GXT_ERROR.POLICY_DRIFT, "drift", { hint: "re-pin" });
  assert.equal(await expectRefusal(Effect.fail(r), GXT_ERROR.POLICY_DRIFT), r);
  await assert.rejects(expectRefusal(Effect.succeed(1), GXT_ERROR.POLICY_DRIFT), /succeeded/);
  await assert.rejects(expectRefusal(Effect.fail(r), GXT_ERROR.POLICY_UNPINNED), /got GXT_POLICY_DRIFT/);
  await assert.rejects(expectRefusal(Effect.fail(new Error("plain")), GXT_ERROR.POLICY_DRIFT), /expected a GXT_POLICY_DRIFT refusal/);
  await assert.rejects(expectRefusal(Effect.die(r), GXT_ERROR.POLICY_DRIFT), /expected a GXT_POLICY_DRIFT refusal/);
  const withDefect = Effect.failCause(Cause.combine(Cause.fail(r), Cause.die(new Error("bug"))));
  await assert.rejects(expectRefusal(withDefect, GXT_ERROR.POLICY_DRIFT), /expected a GXT_POLICY_DRIFT refusal/);
});

test("ADR-0064 lists the same refusal family for every code", () => {
  const adr = readFileSync(`${ROOT}.gitagent/out-of-scope/ADR-0064-effect-migration.md`, "utf8");
  const block = /<!-- refusal-families:begin -->([\s\S]*?)<!-- refusal-families:end -->/.exec(adr)?.[1];
  assert.ok(block, "ADR-0064 has a refusal-families block");
  const listed = new Map<string, string>();
  for (const m of block.matchAll(/^\| `(\w+Refusal)` \| (.+) \|$/gm)) {
    for (const code of m[2].split(",").map((c) => c.trim().replaceAll("`", ""))) listed.set(code, m[1]);
  }
  assert.deepEqual(Object.fromEntries([...listed].sort()), Object.fromEntries(Object.entries(REFUSAL_FAMILY).sort()));
});
