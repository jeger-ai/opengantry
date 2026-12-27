import { runTest } from "#core/testing/run-test.js";
import { PlatformLive } from "#git/platform.js";
import type { Effect } from "effect";
import type { Platform } from "#git/services.js";
import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import fs from "node:fs";
import os from "node:os";
import {
  listArchitectureCredentialSlots,
  loadArchitectureCredential,
  parseCredentialValuesFromStdin,
  removeArchitectureCredential,
  validateCredentialSlot,
  writeArchitectureCredential,
} from "#missions/arch/external/architecture-credential.js";

/** The one credential file under `root`, wherever the store keeps it. */
function findCredential(root: string): string {
  const hit = (fs.readdirSync(root, { recursive: true }) as string[]).find((f) => f.endsWith(".json") && fs.readFileSync(path.join(root, f), "utf8").includes("tok-SECRET"));
  assert.ok(hit, "the credential file");
  return path.join(root, hit);
}

const sync = async <A, E>(effect: Effect.Effect<A, E, Platform>): Promise<A> => runTest(effect, PlatformLive);

test("validateCredentialSlot: accepts architecture/confluence", async () => {
  assert.equal(await sync(validateCredentialSlot("architecture/confluence")), "architecture/confluence");
});

test("validateCredentialSlot: rejects invalid slot", async () => {
  await assert.rejects(async () => sync(validateCredentialSlot("../evil")), /slot must match/);
});

test("writeArchitectureCredential: stores and lists without exposing secret in status path", async () => {
  const dest = fs.mkdtempSync(path.join(os.tmpdir(), "og-arch-cred-"));
  await sync(writeArchitectureCredential(dest, "architecture/wiki", "bearer", { token: "secret-value" }));
  const slots = await sync(listArchitectureCredentialSlots(dest));
  assert.deepEqual(slots, ["architecture/wiki"]);
  const record = await sync(loadArchitectureCredential(dest, "architecture/wiki"));
  assert.equal(record?.values.token, "secret-value");
  assert.equal(await sync(removeArchitectureCredential(dest, "architecture/wiki")), true);
  assert.deepEqual(await sync(listArchitectureCredentialSlots(dest)), []);
});

test("parseCredentialValuesFromStdin: bearer uses whole stdin as token", async () => {
  assert.deepEqual(await sync(parseCredentialValuesFromStdin("bearer", "tok123\n")), { token: "tok123" });
});

test("parseCredentialValuesFromStdin: basic parses JSON", async () => {
  assert.deepEqual(await sync(parseCredentialValuesFromStdin("basic", '{"username":"a","password":"b"}')), {
    username: "a",
    password: "b",
  });
});

test("loadArchitectureCredential: a damaged file is refused without a word of what it holds (MSN-0528)", async () => {
  const dest = fs.mkdtempSync(path.join(os.tmpdir(), "og-arch-cred-"));
  await sync(writeArchitectureCredential(dest, "architecture/wiki", "bearer", { token: "tok-SECRET-value" }));
  const file = findCredential(dest);
  const text = fs.readFileSync(file, "utf8");
  // The parser's message quotes the place of the fault: once in the middle of the token, once right behind it.
  for (const damaged of [text.replace('"tok-SECRET', "tok-SECRET"), text.replace('SECRET-value"', "SECRET-value")]) {
    assert.notEqual(damaged, text);
    fs.writeFileSync(file, damaged);
    await assert.rejects(async () => sync(loadArchitectureCredential(dest, "architecture/wiki")), (e: Error) => {
      assert.match(e.message, /architecture credential must be a JSON object/);
      assert.doesNotMatch(`${e.message} ${String((e as { stack?: string }).stack)}`, /tok-|SECRET|value"/);
      return true;
    });
  }
});
