import { runTest } from "#core/testing/run-test.js";
import { PlatformLive } from "#git/platform.js";
import type { Effect } from "effect";
import type { Platform } from "#git/services.js";
import test from "node:test";
import assert from "node:assert/strict";
import { getRepoRoot } from "./test-git.js";
import {
  loadArchitecturePointer,
  validateArchitecturePointer,
} from "#missions/arch/external/architecture-pointer.js";
import { composeArchitecturePointer } from "#missions/init/init-compose.js";
import { defaultInitProfile } from "#missions/init/init-profile.js";

const sync = async <A, E>(effect: Effect.Effect<A, E, Platform>): Promise<A> => runTest(effect, PlatformLive);

test("validateArchitecturePointer: accepts file, directory, external", async () => {
  assert.deepEqual(
    (await sync(validateArchitecturePointer({
      schema_version: "0.1.0",
      kind: "file",
      location: "docs/ARCHITECTURE.md",
      read_hint: "Read the markdown file.",
    }))).kind,
    "file",
  );
  assert.deepEqual(
    (await sync(validateArchitecturePointer({
      schema_version: "0.1.0",
      kind: "directory",
      location: "docs/architecture",
      read_hint: "List the folder; read README first.",
    }))).kind,
    "directory",
  );
  assert.deepEqual(
    (await sync(validateArchitecturePointer({
      schema_version: "0.1.0",
      kind: "external",
      location: "https://wiki.example.com/architecture",
      read_hint: "Fetch the wiki index via browser or MCP.",
    }))).kind,
    "external",
  );
});

test("composeArchitecturePointer: default profile is unset", () => {
  const pointer = composeArchitecturePointer(defaultInitProfile());
  assert.equal(pointer.kind, "unset");
  assert.equal(pointer.location, "");
});

test("validateArchitecturePointer: accepts unset without location", async () => {
  const pointer = await sync(validateArchitecturePointer({
    schema_version: "0.1.0",
    kind: "unset",
    location: "",
    read_hint: "Ask the user.",
    discovery: { skill: ".gitagent/planner/ARCHITECTURE-DISCOVERY.md" },
  }));
  assert.equal(pointer.kind, "unset");
});

test("validateArchitecturePointer: accepts access block", async () => {
  const pointer = await sync(validateArchitecturePointer({
    schema_version: "0.1.0",
    kind: "external",
    location: "https://wiki.example.com/arch",
    read_hint: "Read wiki.",
    access: {
      required: true,
      tool: "confluence",
      credential_slot: "architecture/confluence",
      auth_hint: "PAT",
      detect: ["atlassian"],
    },
  }));
  assert.equal(pointer.access?.required, true);
  assert.equal(pointer.access?.credential_slot, "architecture/confluence");
});

test("loadArchitecturePointer: loads specimen repo pointer", async () => {
  const root = getRepoRoot();
  const pointer = await sync(loadArchitecturePointer(root));
  assert.equal(pointer.kind, "file");
  assert.equal(pointer.location, "docs/ARCHITECTURE.md");
});
