import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import fs from "node:fs";
import os from "node:os";
import { execSync } from "node:child_process";
import {
  createDraftToken,
  verifyDraftToken,
  DraftTokenRefused,
} from "#missions/draft-token.js";
import { canonicalJson } from "#core/canonical-json.js";
import { getRepoRoot } from "#git/git.js";
import { emptyDraftTokenInterrogationFields } from "./test-fixtures.js";

test("draft-token: stateless sign/verify roundtrip", () => {
  const ogRoot = getRepoRoot();
  const dest = fs.mkdtempSync(path.join(os.tmpdir(), "og-draft-"));
  fs.mkdirSync(path.join(dest, ".gitagent", "foreman"), { recursive: true });
  fs.copyFileSync(
    path.join(ogRoot, ".gitagent", "foreman", "MANIFEST.yaml"),
    path.join(dest, ".gitagent", "foreman", "MANIFEST.yaml"),
  );
  execSync("git init", { cwd: dest, stdio: "pipe" });
  execSync('git config user.email "teacher@example.com"', { cwd: dest, stdio: "pipe" });
  execSync('git config user.name "Fixture"', { cwd: dest, stdio: "pipe" });
  execSync("git add .", { cwd: dest, stdio: "pipe" });
  execSync('git commit -m "init"', { cwd: dest, stdio: "pipe" });

  const prevCwd = process.cwd();
  process.chdir(dest);
  try {
    const created = createDraftToken(dest, {
      title: "Add hover state",
      msn_id: "MSN-0101",
      skill_key: "gantry",
      gate_command: "npm test",
      ...emptyDraftTokenInterrogationFields(),
    });
    const verified = verifyDraftToken(dest, created.draft_token, { consume: false });
    assert.equal(verified.msn_id, "MSN-0101");
    assert.equal(verified.title, "Add hover state");
  } finally {
    process.chdir(prevCwd);
  }
});

test("draft-token: replay rejected on second consume", () => {
  const ogRoot = getRepoRoot();
  const dest = fs.mkdtempSync(path.join(os.tmpdir(), "og-draft-replay-"));
  fs.mkdirSync(path.join(dest, ".gitagent", "foreman"), { recursive: true });
  fs.copyFileSync(
    path.join(ogRoot, ".gitagent", "foreman", "MANIFEST.yaml"),
    path.join(dest, ".gitagent", "foreman", "MANIFEST.yaml"),
  );
  execSync("git init", { cwd: dest, stdio: "pipe" });
  execSync('git config user.email "teacher@example.com"', { cwd: dest, stdio: "pipe" });
  execSync('git config user.name "Fixture"', { cwd: dest, stdio: "pipe" });
  execSync("git add .", { cwd: dest, stdio: "pipe" });
  execSync('git commit -m "init"', { cwd: dest, stdio: "pipe" });

  const prevCwd = process.cwd();
  process.chdir(dest);
  try {
    const created = createDraftToken(dest, {
      title: "Replay test",
      msn_id: "MSN-0102",
      skill_key: "gantry",
      gate_command: "npm test",
      ...emptyDraftTokenInterrogationFields(),
    });
    verifyDraftToken(dest, created.draft_token, { consume: true });
    assert.throws(
      () => verifyDraftToken(dest, created.draft_token, { consume: true }),
      (e: unknown) => e instanceof DraftTokenRefused && e.code === "TOKEN_REPLAYED",
    );
  } finally {
    process.chdir(prevCwd);
  }
});

test("draft-token: canonicalJson is deterministic", () => {
  const a = canonicalJson({ b: 2, a: 1, nested: { z: 1, y: 2 } });
  const b = canonicalJson({ nested: { y: 2, z: 1 }, a: 1, b: 2 });
  assert.equal(a, b);
});

test("draft-token: v1 token rejected", () => {
  const ogRoot = getRepoRoot();
  const dest = fs.mkdtempSync(path.join(os.tmpdir(), "og-draft-v1-"));
  fs.mkdirSync(path.join(dest, ".gitagent", "foreman"), { recursive: true });
  fs.copyFileSync(
    path.join(ogRoot, ".gitagent", "foreman", "MANIFEST.yaml"),
    path.join(dest, ".gitagent", "foreman", "MANIFEST.yaml"),
  );
  execSync("git init", { cwd: dest, stdio: "pipe" });
  execSync('git config user.email "teacher@example.com"', { cwd: dest, stdio: "pipe" });
  execSync('git config user.name "Fixture"', { cwd: dest, stdio: "pipe" });
  execSync("git add .", { cwd: dest, stdio: "pipe" });
  execSync('git commit -m "init"', { cwd: dest, stdio: "pipe" });

  const prevCwd = process.cwd();
  process.chdir(dest);
  try {
    const created = createDraftToken(dest, {
      title: "v1 reject",
      msn_id: "MSN-0103",
      skill_key: "gantry",
      gate_command: "npm test",
      ...emptyDraftTokenInterrogationFields(),
    });
    const parts = created.draft_token.split(".");
    const payloadRaw = Buffer.from(parts[0], "base64url").toString("utf8");
    const payload = JSON.parse(payloadRaw) as Record<string, unknown>;
    payload.v = 1;
    const v1Token = `${Buffer.from(JSON.stringify(payload), "utf8").toString("base64url")}.${parts[1]}`;
    assert.throws(
      () => verifyDraftToken(dest, v1Token, { consume: false }),
      (e: unknown) => e instanceof DraftTokenRefused && e.code === "TOKEN_MALFORMED",
    );
  } finally {
    process.chdir(prevCwd);
  }
});

test("draft-token: gate_adapter round-trips through the signed payload; generic is omitted", () => {
  const ogRoot = getRepoRoot();
  const dest = fs.mkdtempSync(path.join(os.tmpdir(), "og-draft-adapter-"));
  fs.mkdirSync(path.join(dest, ".gitagent", "foreman"), { recursive: true });
  fs.copyFileSync(
    path.join(ogRoot, ".gitagent", "foreman", "MANIFEST.yaml"),
    path.join(dest, ".gitagent", "foreman", "MANIFEST.yaml"),
  );
  execSync("git init", { cwd: dest, stdio: "pipe" });
  execSync('git config user.email "teacher@example.com"', { cwd: dest, stdio: "pipe" });
  execSync('git config user.name "Fixture"', { cwd: dest, stdio: "pipe" });
  execSync("git add .", { cwd: dest, stdio: "pipe" });
  execSync('git commit -m "init"', { cwd: dest, stdio: "pipe" });

  const prevCwd = process.cwd();
  process.chdir(dest);
  try {
    const eslint = createDraftToken(dest, {
      title: "Lint gate",
      msn_id: "MSN-0104",
      skill_key: "gantry",
      gate_command: "npx eslint --format json src",
      gate_adapter: "eslint",
      ...emptyDraftTokenInterrogationFields(),
    });
    assert.equal(verifyDraftToken(dest, eslint.draft_token, { consume: false }).gate_adapter, "eslint");

    const generic = createDraftToken(dest, {
      title: "Generic gate",
      msn_id: "MSN-0105",
      skill_key: "gantry",
      gate_command: "npm test",
      gate_adapter: "generic",
      ...emptyDraftTokenInterrogationFields(),
    });
    assert.equal("gate_adapter" in generic.payload, false);

    const parts = eslint.draft_token.split(".");
    const payload = JSON.parse(Buffer.from(parts[0]!, "base64url").toString("utf8")) as Record<string, unknown>;
    payload.gate_adapter = "jest";
    const tampered = `${Buffer.from(JSON.stringify(payload), "utf8").toString("base64url")}.${parts[1]}`;
    assert.throws(
      () => verifyDraftToken(dest, tampered, { consume: false }),
      (e: unknown) => e instanceof DraftTokenRefused && e.code === "TOKEN_MALFORMED",
    );
  } finally {
    process.chdir(prevCwd);
  }
});
