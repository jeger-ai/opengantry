import { runBridgeSync } from "#core/run-bridge.js";
import { bridgePlatform } from "#git/bridge-platform.js";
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

const sync = <A, E>(effect: Effect.Effect<A, E, Platform>): A => runBridgeSync(effect, bridgePlatform());

test("validateCredentialSlot: accepts architecture/confluence", () => {
  assert.equal(sync(validateCredentialSlot("architecture/confluence")), "architecture/confluence");
});

test("validateCredentialSlot: rejects invalid slot", () => {
  assert.throws(() => sync(validateCredentialSlot("../evil")), /slot must match/);
});

test("writeArchitectureCredential: stores and lists without exposing secret in status path", () => {
  const dest = fs.mkdtempSync(path.join(os.tmpdir(), "og-arch-cred-"));
  sync(writeArchitectureCredential(dest, "architecture/wiki", "bearer", { token: "secret-value" }));
  const slots = sync(listArchitectureCredentialSlots(dest));
  assert.deepEqual(slots, ["architecture/wiki"]);
  const record = sync(loadArchitectureCredential(dest, "architecture/wiki"));
  assert.equal(record?.values.token, "secret-value");
  assert.equal(sync(removeArchitectureCredential(dest, "architecture/wiki")), true);
  assert.deepEqual(sync(listArchitectureCredentialSlots(dest)), []);
});

test("parseCredentialValuesFromStdin: bearer uses whole stdin as token", () => {
  assert.deepEqual(sync(parseCredentialValuesFromStdin("bearer", "tok123\n")), { token: "tok123" });
});

test("parseCredentialValuesFromStdin: basic parses JSON", () => {
  assert.deepEqual(sync(parseCredentialValuesFromStdin("basic", '{"username":"a","password":"b"}')), {
    username: "a",
    password: "b",
  });
});
