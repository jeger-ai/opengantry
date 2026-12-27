import { runTest } from "#core/testing/run-test.js";
import { PlatformLive } from "#git/platform.js";
import { Effect } from "effect";
import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import fs from "node:fs";
import os from "node:os";
import { execSync, spawnSync } from "node:child_process";
import { getRepoRoot } from "./test-git.js";
import { writeBypassGitNote } from "#missions/break-glass.js";
import { canonicalJson } from "#core/canonical-json.js";
import { gitInitCommit, gitCommit } from "./test-fixtures.js";
import { writeOrgPolicyRepo } from "./test-org-fixtures.js";
import { PLANNER_EMAIL } from "./test-shared.js";
import { loadManifestEffect } from "#missions/manifest.js";
import { isMsnEnforcedPath } from "#core/trusted-automation.js";
import { manifestMsnEnforcedLaw } from "#missions/trusted-automation.js";

const CLI = path.join(getRepoRoot(), "dist", "cli", "index.js");

function cli(dest: string, args: string[]): { status: number | null; out: string } {
  const r = spawnSync(process.execPath, [CLI, ...args], { cwd: dest, encoding: "utf8", env: { ...process.env, NO_COLOR: "1" } });
  return { status: r.status, out: `${r.stdout ?? ""}${r.stderr ?? ""}` };
}

function repoWithManifest(prefix: string): string {
  const dest = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  fs.writeFileSync(path.join(dest, "README.md"), "r\n", "utf8");
  fs.mkdirSync(path.join(dest, ".gitagent/foreman"), { recursive: true });
  fs.copyFileSync(path.join(getRepoRoot(), ".gitagent/foreman/MANIFEST.yaml"), path.join(dest, ".gitagent/foreman/MANIFEST.yaml"));
  gitInitCommit(dest, "init", PLANNER_EMAIL);
  return dest;
}

function head(dest: string): string {
  return execSync("git rev-parse HEAD", { cwd: dest, encoding: "utf8" }).trim();
}

test("ci msn-range: fails on a .gitagent touch without an [MSN] subject, passes with one", () => {
  const dest = repoWithManifest("og-ci-msn-");
  const baseSha = head(dest);
  fs.writeFileSync(path.join(dest, ".gitagent", "touch.txt"), "x\n", "utf8");
  gitCommit(dest, "bad subject no msn", PLANNER_EMAIL);
  const badSha = head(dest);
  const bad = cli(dest, ["ci", "msn-range", "--base", baseSha, "--head", badSha]);
  assert.notEqual(bad.status, 0);
  assert.match(bad.out, /MSN check FAILED/);

  fs.writeFileSync(path.join(dest, ".gitagent", "touch2.txt"), "y\n", "utf8");
  gitCommit(dest, "[MSN-8888] legislate gxt", PLANNER_EMAIL);
  const good = cli(dest, ["ci", "msn-range", "--base", badSha, "--head", head(dest)]);
  assert.equal(good.status, 0, good.out);
  assert.match(good.out, /MSN commit subjects OK/);
});

test("ci msn-range: accepts a Planner-signed gxt-bypass git note without an [MSN] subject; an unsigned v1 note no longer counts (MSN-0385)", { skip: spawnSync("ssh-keygen", ["-?"]).error ? "ssh-keygen not available" : false }, async () => {
  const dest = repoWithManifest("og-ci-bypass-");
  // MSN-0385: the note is checked against the base commit's Planner keys.
  const key = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "og-ci-bypass-key-")), "planner");
  assert.equal(spawnSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", key]).status, 0);
  fs.writeFileSync(path.join(dest, ".gitagent/foreman/PLANNER.signing.pub"), `${PLANNER_EMAIL} ${fs.readFileSync(`${key}.pub`, "utf8").split(" ").slice(0, 2).join(" ")}\n`);
  gitCommit(dest, "[MSN-0999] planner key", PLANNER_EMAIL);
  const baseSha = head(dest);
  fs.writeFileSync(path.join(dest, ".gitagent", "touch.txt"), "x\n", "utf8");
  gitCommit(dest, "no msn subject on gxt touch", PLANNER_EMAIL);
  const badSha = head(dest);
  assert.notEqual(cli(dest, ["ci", "msn-range", "--base", baseSha, "--head", badSha]).status, 0);
  // Before MSN-0385 this note passed: it proves nothing about the secret.
  await runTest(writeBypassGitNote(dest, badSha, { v: 1, reason: "emergency hotfix documented in note", ts: new Date().toISOString(), msn_id: "MSN-0999" }), PlatformLive);
  const unsigned = cli(dest, ["ci", "msn-range", "--base", baseSha, "--head", badSha]);
  assert.notEqual(unsigned.status, 0, unsigned.out);
  assert.match(unsigned.out, /version 1, unsigned, which no longer counts/);
  const body = { v: 2, reason: "emergency hotfix documented in note", ts: new Date().toISOString(), msn_id: "MSN-0999", commit: badSha, signer: PLANNER_EMAIL };
  const msg = `${key}.msg`;
  fs.writeFileSync(msg, canonicalJson(body));
  assert.equal(spawnSync("ssh-keygen", ["-Y", "sign", "-f", key, "-n", "opengantry-break-glass", msg]).status, 0);
  await runTest(writeBypassGitNote(dest, badSha, { ...body, signature: fs.readFileSync(`${msg}.sig`, "utf8") }), PlatformLive);
  const good = cli(dest, ["ci", "msn-range", "--base", baseSha, "--head", badSha]);
  assert.equal(good.status, 0, good.out);
});

test("ci msn-range: enforces the MSN subject on MANIFEST tmvc_roots (src/cli)", () => {
  const dest = repoWithManifest("og-ci-msn-cli-");
  const baseSha = head(dest);
  fs.mkdirSync(path.join(dest, "src/cli"), { recursive: true });
  fs.writeFileSync(path.join(dest, "src/cli", "touch.ts"), "export {}\n", "utf8");
  gitCommit(dest, "no msn on cli touch", PLANNER_EMAIL);
  const badSha = head(dest);
  assert.notEqual(cli(dest, ["ci", "msn-range", "--base", baseSha, "--head", badSha]).status, 0);
  fs.writeFileSync(path.join(dest, "src/cli", "touch2.ts"), "export const x = 1\n", "utf8");
  gitCommit(dest, "[MSN-7777] gantry cli change", PLANNER_EMAIL);
  const good = cli(dest, ["ci", "msn-range", "--base", badSha, "--head", head(dest)]);
  assert.equal(good.status, 0, good.out);
});

test("ci msn-range: BASE_SHA and HEAD_SHA in the environment stand in for the flags; a missing base exits 2", () => {
  const dest = repoWithManifest("og-ci-env-");
  const baseSha = head(dest);
  fs.writeFileSync(path.join(dest, "README.md"), "changed\n", "utf8");
  gitCommit(dest, "docs only", PLANNER_EMAIL);
  const r = spawnSync(process.execPath, [CLI, "ci", "msn-range"], { cwd: dest, encoding: "utf8", env: { ...process.env, BASE_SHA: baseSha, HEAD_SHA: head(dest) } });
  assert.equal(r.status, 0, `${r.stdout}${r.stderr}`);
  const missing = spawnSync(process.execPath, [CLI, "ci", "msn-range"], { cwd: dest, encoding: "utf8", env: { ...process.env, BASE_SHA: "", HEAD_SHA: "" } });
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr ?? "", /--base <ref> is required/);
});

test("ci upgrade-tmp: passes on a clean repo", () => {
  const dest = repoWithManifest("og-ci-upgrade-tmp-");
  const r = cli(dest, ["ci", "upgrade-tmp"]);
  assert.equal(r.status, 0, r.out);
  assert.match(r.out, /upgrade-tmp OK/);
});

test("MSN-enforced paths: the specimen manifest covers src/cli and the fixed substrate paths", async () => {
  const law = await runTest(Effect.flatMap(loadManifestEffect(getRepoRoot()), (m) => manifestMsnEnforcedLaw(getRepoRoot(), m)), PlatformLive);
  // MSN-0499: the code lives in packages/ since 4.0, and the files that judge it are law.
  for (const p of ["src/cli/a.ts", "packages/a.ts", "scripts/a.sh", "templates/a", "test/a.ts", "eslint.config.js", "TARGET_ARCHITECTURE.yaml", ".github/workflows/a.yml", ".gitagent/a", "EXECUTOR_LOG.md"]) assert.ok(isMsnEnforcedPath(p, law), p);
  assert.equal(isMsnEnforcedPath("docs/a.md", law), false);
});

test("ci: a change in a forbidden zone needs a mission, whichever skill or policy forbids it (MSN-0515)", async (t) => {
  const dest = fs.mkdtempSync(path.join(os.tmpdir(), "og-ci-zones-"));
  writeOrgPolicyRepo(dest, getRepoRoot(), "manifest_constraints:\n  forbidden_zones_add: [infra/]\n");
  const skill = (roots: string, zones: string) => `{ trust_threshold: Tier-2, tmvc_roots: [${roots}], forbidden_zones: [${zones}] }`;
  fs.writeFileSync(path.join(dest, ".gitagent/foreman/MANIFEST.yaml"), `schema_version: "0.5.0"\nskills:\n  ui: ${skill("src/ui/", 'src/auth/, "**/conftest.py", "secrets/*.key?"')}\n  open: ${skill("src/lib/", "")}\npath_risks: {}\nrisk_keywords: []\n`);
  gitInitCommit(dest, "init", PLANNER_EMAIL);
  const range = (file: string, subject: string) => {
    const base = head(dest);
    fs.mkdirSync(path.dirname(path.join(dest, file)), { recursive: true });
    fs.writeFileSync(path.join(dest, file), "x\n");
    gitCommit(dest, subject, PLANNER_EMAIL);
    const at = ["--base", base, "--head", head(dest)];
    return { subjects: cli(dest, ["ci", "msn-range", ...at]), missions: cli(dest, ["ci", "verify-missions", ...at]) };
  };
  for (const file of ["src/auth/login.ts", "app/tests/conftest.py", "infra/main.tf", "secrets/a.key "]) {
    await t.test(file, () => {
      const r = range(file, "no mission");
      assert.equal(r.subjects.status, 1, r.subjects.out);
      assert.match(r.subjects.out, /MSN check FAILED/);
      assert.equal(r.missions.status, 1, r.missions.out);
      assert.match(r.missions.out, /no mission file under \.gitagent\/missions/);
      const named = file.startsWith("infra/") ? /MSN-enforced/ : /is a forbidden zone of the manifest/; // infra/ is the policy's
      for (const out of [r.subjects.out, r.missions.out]) assert.match(out, named);
    });
  }
  await t.test("control: a skill's edit root is not called a zone", () => {
    const r = range("src/ui/a.ts", "no mission");
    assert.equal(r.missions.status, 1, r.missions.out);
    for (const out of [r.subjects.out, r.missions.out]) assert.doesNotMatch(out, /forbidden zone/);
  });
  await t.test("control: a path no skill roots or forbids", () => {
    const r = range("src/authors.ts", "no mission");
    assert.equal(r.subjects.status, 0, r.subjects.out);
    assert.equal(r.missions.status, 0, r.missions.out);
  });
  await t.test("the policy cannot be read: neither check passes", () => {
    fs.renameSync(path.join(dest, ".gitagent/history/policy"), path.join(dest, ".gitagent/history/gone"));
    const r = range("src/authors2.ts", "no mission");
    for (const c of [r.subjects, r.missions]) {
      assert.notEqual(c.status, 0, c.out);
      assert.match(c.out, /GXT_POLICY_/);
    }
  });
});

test("MSN-enforced paths: the zone ./ is the whole repository, like . (MSN-0515)", async () => {
  for (const zone of ["./", "."]) {
    const manifest = { skills: { ui: { tmvc_roots: [], forbidden_zones: [zone] } } } as never;
    const law = await runTest(manifestMsnEnforcedLaw(fs.mkdtempSync(path.join(os.tmpdir(), "og-ci-root-")), manifest), PlatformLive);
    assert.ok(isMsnEnforcedPath("docs/a.md", law), zone);
  }
});

test("ci msn-range: a shallow clone that ends inside the range is refused; one that holds the whole range is judged (MSN-0528)", () => {
  const origin = repoWithManifest("og-ci-shallow-");
  const baseSha = head(origin);
  // The bad commit is the oldest of three, so a clone of depth 2 does not hold it.
  fs.writeFileSync(path.join(origin, ".gitagent", "touch.txt"), "x\n", "utf8");
  gitCommit(origin, "no mission", PLANNER_EMAIL);
  for (const n of ["one", "two"]) {
    fs.writeFileSync(path.join(origin, "README.md"), `${n}\n`, "utf8");
    gitCommit(origin, `docs ${n}`, PLANNER_EMAIL);
  }
  const range = (depth: number): { status: number | null; out: string } => {
    const dest = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "og-ci-shallow-clone-")), "c");
    execSync(`git clone -q --depth ${String(depth)} file://${origin} ${dest}`, { stdio: "pipe" });
    // As actions/checkout does for a base it is given: the commit is there, the way to it is not.
    execSync(`git fetch -q --depth 1 origin ${baseSha}`, { cwd: dest, stdio: "pipe" });
    return cli(dest, ["ci", "msn-range", "--base", baseSha, "--head", head(origin)]);
  };
  execSync("git config uploadpack.allowAnySHA1InWant true", { cwd: origin, stdio: "pipe" });
  const cut = range(2);
  assert.equal(cut.status, 1, cut.out);
  assert.match(cut.out, /this shallow clone ends inside the range, at [0-9a-f]{40}/);
  assert.match(cut.out, /git fetch --unshallow/);
  const whole = range(4);
  assert.equal(whole.status, 1, whole.out);
  assert.match(whole.out, /touches MSN-enforced paths but subject does not start with/, "judged, and the bad commit is found");
  assert.doesNotMatch(whole.out, /shallow clone ends/);
});
