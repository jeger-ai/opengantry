import { runTest } from "#core/testing/run-test.js";
import { PlatformLive } from "#git/platform.js";
import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import fs from "node:fs";
import os from "node:os";
import { getRepoRoot } from "./test-git.js";
import { commitSubjectHasMsnPrefix, ENV_MSN_SCAN_DEPTH, resolveMsnScanDepth } from "#git/msn-commits.js";
import { assertPlannerMissionProof, missionPathRepoRelative } from "#missions/git/git-proof.js";
import { isRefusal } from "#core/refusal.js";
import { writeMiniGantryRepo, gitInitCommit, gitInitCommitWithBody } from "./test-fixtures.js";
import { execSync } from "node:child_process";
import { PLANNER_EMAIL, OTHER_EMAIL, withPlannerEnv } from "./test-shared.js";

test("commitSubjectHasMsnPrefix: requires tag on subject line", () => {
  assert.equal(commitSubjectHasMsnPrefix("[MSN-0999] legislate", "MSN-0999"), true);
  assert.equal(commitSubjectHasMsnPrefix("  [MSN-0999] legislate", "MSN-0999"), true);
  assert.equal(commitSubjectHasMsnPrefix("init only", "MSN-0999"), false);
  assert.equal(commitSubjectHasMsnPrefix("[MSN-0001] x", "MSN-0999"), false);
});


test("git-proof: MISSION_MISSING_MSN", async () => {
  const dest = fs.mkdtempSync(path.join(os.tmpdir(), "og-gitpf-"));
  fs.mkdirSync(path.join(dest, ".gitagent", "missions"), { recursive: true });
  const missionAbs = path.join(dest, ".gitagent", "missions", "nomsn.md");
  fs.writeFileSync(
    missionAbs,
    `## 3. Deterministic gate\n\n**Command:** \`echo 1\`\n**Success criteria:** 1\n`,
    "utf8",
  );
  await assert.rejects(
    async () => runTest(assertPlannerMissionProof(dest, missionAbs), PlatformLive),
    (e: unknown) => {
      assert.ok(isRefusal(e), "a git-proof refusal (MSN-0460)");
      assert.match(String(e.message), /MISSION_MISSING_MSN/);
      assert.ok(e.hint?.includes("example.verify.yaml"));
      return true;
    },
  );
});


test("git-proof: missionPathRepoRelative rejects outside repo", async () => {
  const root = getRepoRoot();
  await assert.rejects(async () => runTest(missionPathRepoRelative(root, "/nonexistent-outside/opengantry.md"), PlatformLive), /outside repository/);
});


test("git-proof: PLANNER_IDENTITY_UNCONFIGURED", async () => {
  const ogRoot = getRepoRoot();
  const dest = fs.mkdtempSync(path.join(os.tmpdir(), "og-gitpf-"));
  writeMiniGantryRepo(dest, ogRoot);
  gitInitCommit(dest, "[MSN-0999] legislate", PLANNER_EMAIL);
  execSync("git config --unset user.email", { cwd: dest, stdio: "pipe" });
  execSync("git config --unset user.name", { cwd: dest, stdio: "pipe" });
  const missionAbs = path.join(dest, ".gitagent", "missions", "m.yaml");
  const prev = process.env.GANTRY_PLANNER_EMAILS;
  delete process.env.GANTRY_PLANNER_EMAILS;
  try {
    await assert.rejects(async () => runTest(assertPlannerMissionProof(dest, missionAbs), PlatformLive), /PLANNER_IDENTITY_UNCONFIGURED/);
  } finally {
    if (prev === undefined) delete process.env.GANTRY_PLANNER_EMAILS;
    else process.env.GANTRY_PLANNER_EMAILS = prev;
  }
});


test("git-proof: NO_MSN_COMMITS", async () => {
  const ogRoot = getRepoRoot();
  const dest = fs.mkdtempSync(path.join(os.tmpdir(), "og-gitpf-"));
  writeMiniGantryRepo(dest, ogRoot);
  gitInitCommit(dest, "no msn prefix", PLANNER_EMAIL);
  const missionAbs = path.join(dest, ".gitagent", "missions", "m.yaml");
  await withPlannerEnv(async () => {
    await assert.rejects(async () => runTest(assertPlannerMissionProof(dest, missionAbs), PlatformLive), /NO_MSN_COMMITS/);
  });
});


test("git-proof: [MSN] only in commit body does not satisfy stamp", async () => {
  const ogRoot = getRepoRoot();
  const dest = fs.mkdtempSync(path.join(os.tmpdir(), "og-gitpf-body"));
  writeMiniGantryRepo(dest, ogRoot);
  gitInitCommitWithBody(
    dest,
    "docs: tweak readme only",
    "[MSN-0999] this MSN tag appears only in the body, not the subject",
    PLANNER_EMAIL,
  );
  const missionAbs = path.join(dest, ".gitagent", "missions", "m.yaml");
  await withPlannerEnv(async () => {
    await assert.rejects(async () => runTest(assertPlannerMissionProof(dest, missionAbs), PlatformLive), /NO_MSN_COMMITS/);
  });
});


test("git-proof: NO_PLANNER_MSN_COMMIT", async () => {
  const ogRoot = getRepoRoot();
  const dest = fs.mkdtempSync(path.join(os.tmpdir(), "og-gitpf-"));
  writeMiniGantryRepo(dest, ogRoot);
  gitInitCommit(dest, "[MSN-0999] other only", OTHER_EMAIL);
  const missionAbs = path.join(dest, ".gitagent", "missions", "m.yaml");
  await withPlannerEnv(async () => {
    await assert.rejects(async () => runTest(assertPlannerMissionProof(dest, missionAbs), PlatformLive), /NO_PLANNER_MSN_COMMIT/);
  });
});


test("git-proof: accepts Planner stamp when newer [MSN] commit is non-Planner", async () => {
  const ogRoot = getRepoRoot();
  const dest = fs.mkdtempSync(path.join(os.tmpdir(), "og-gitpf-"));
  writeMiniGantryRepo(dest, ogRoot);
  gitInitCommit(dest, "[MSN-0999] planner", PLANNER_EMAIL);
  execSync(`git config user.email "${OTHER_EMAIL}"`, { cwd: dest, stdio: "pipe" });
  fs.writeFileSync(path.join(dest, "extra.txt"), "x", "utf8");
  execSync("git add extra.txt", { cwd: dest, stdio: "pipe" });
  execSync('git commit -m "[MSN-0999] executor follow-up"', { cwd: dest, stdio: "pipe" });
  const missionAbs = path.join(dest, ".gitagent", "missions", "m.yaml");
  await withPlannerEnv(async () => {
    assert.equal(await runTest(assertPlannerMissionProof(dest, missionAbs), PlatformLive), "MSN-0999");
  });
});


test("git-proof: a later Planner-email [MSN] commit that leaves the mission alone does not displace the stamp (RULES §6.1)", async () => {
  const ogRoot = getRepoRoot();
  const dest = fs.mkdtempSync(path.join(os.tmpdir(), "og-gitpf-"));
  writeMiniGantryRepo(dest, ogRoot);
  gitInitCommit(dest, "[MSN-0999] planner mission", PLANNER_EMAIL);
  fs.writeFileSync(path.join(dest, "noise.txt"), "n", "utf8");
  execSync("git add noise.txt", { cwd: dest, stdio: "pipe" });
  execSync('git commit -m "[MSN-0999] noise only"', { cwd: dest, stdio: "pipe" });
  const missionAbs = path.join(dest, ".gitagent", "missions", "m.yaml");
  await withPlannerEnv(async () => {
    assert.equal(await runTest(assertPlannerMissionProof(dest, missionAbs), PlatformLive), "MSN-0999");
  });
});


test("git-proof: MISSION_FILE_NOT_MODIFIED_BY_PLANNER when no Planner [MSN] commit touches the mission", async () => {
  const ogRoot = getRepoRoot();
  const dest = fs.mkdtempSync(path.join(os.tmpdir(), "og-gitpf-"));
  writeMiniGantryRepo(dest, ogRoot);
  gitInitCommit(dest, "[MSN-0999] mission by someone else", OTHER_EMAIL);
  execSync(`git config user.email "${PLANNER_EMAIL}"`, { cwd: dest, stdio: "pipe" });
  fs.writeFileSync(path.join(dest, "noise.txt"), "n", "utf8");
  execSync("git add noise.txt", { cwd: dest, stdio: "pipe" });
  execSync('git commit -m "[MSN-0999] planner noise only"', { cwd: dest, stdio: "pipe" });
  const missionAbs = path.join(dest, ".gitagent", "missions", "m.yaml");
  await withPlannerEnv(async () => {
    await assert.rejects(
      async () => runTest(assertPlannerMissionProof(dest, missionAbs), PlatformLive),
      /MISSION_FILE_NOT_MODIFIED_BY_PLANNER/,
    );
  });
});


test("resolveMsnScanDepth: explicit option overrides env and default", () => {
  const prev = process.env[ENV_MSN_SCAN_DEPTH];
  process.env[ENV_MSN_SCAN_DEPTH] = "500";
  try {
    assert.equal(resolveMsnScanDepth(50), 50);
    assert.equal(resolveMsnScanDepth(undefined), 500);
  } finally {
    if (prev === undefined) delete process.env[ENV_MSN_SCAN_DEPTH];
    else process.env[ENV_MSN_SCAN_DEPTH] = prev;
  }
});


test("git-proof: scanDepth option reaches Planner stamp beyond default window", async () => {
  const ogRoot = getRepoRoot();
  const dest = fs.mkdtempSync(path.join(os.tmpdir(), "og-gitpf-depth-"));
  writeMiniGantryRepo(dest, ogRoot);
  gitInitCommit(dest, "[MSN-0999] planner legislate", PLANNER_EMAIL);
  for (let i = 0; i < 5; i++) {
    fs.writeFileSync(path.join(dest, `layer-${i}.txt`), String(i), "utf8");
    execSync(`git add layer-${i}.txt`, { cwd: dest, stdio: "pipe" });
    execSync(`git commit -m "chore: filler ${i}"`, { cwd: dest, stdio: "pipe" });
  }
  const missionAbs = path.join(dest, ".gitagent", "missions", "m.yaml");
  await withPlannerEnv(async () => {
    await assert.rejects(
      async () => runTest(assertPlannerMissionProof(dest, missionAbs, { scanDepth: 1 }), PlatformLive),
      /NO_MSN_COMMITS/,
    );
    assert.equal(await runTest(assertPlannerMissionProof(dest, missionAbs, { scanDepth: 10 }), PlatformLive), "MSN-0999");
  });
});


test("git-proof: GANTRY_MSN_SCAN_DEPTH env reaches Planner stamp", async () => {
  const ogRoot = getRepoRoot();
  const dest = fs.mkdtempSync(path.join(os.tmpdir(), "og-gitpf-env-depth-"));
  writeMiniGantryRepo(dest, ogRoot);
  gitInitCommit(dest, "[MSN-0999] planner legislate", PLANNER_EMAIL);
  for (let i = 0; i < 5; i++) {
    fs.writeFileSync(path.join(dest, `env-layer-${i}.txt`), String(i), "utf8");
    execSync(`git add env-layer-${i}.txt`, { cwd: dest, stdio: "pipe" });
    execSync(`git commit -m "chore: env filler ${i}"`, { cwd: dest, stdio: "pipe" });
  }
  const missionAbs = path.join(dest, ".gitagent", "missions", "m.yaml");
  const prev = process.env[ENV_MSN_SCAN_DEPTH];
  process.env[ENV_MSN_SCAN_DEPTH] = "1";
  try {
    await withPlannerEnv(async () => {
      await assert.rejects(async () => runTest(assertPlannerMissionProof(dest, missionAbs), PlatformLive), /NO_MSN_COMMITS/);
    });
    process.env[ENV_MSN_SCAN_DEPTH] = "10";
    await withPlannerEnv(async () => {
      assert.equal(await runTest(assertPlannerMissionProof(dest, missionAbs), PlatformLive), "MSN-0999");
    });
  } finally {
    if (prev === undefined) delete process.env[ENV_MSN_SCAN_DEPTH];
    else process.env[ENV_MSN_SCAN_DEPTH] = prev;
  }
});


test("git-proof: MISSION_OUTSIDE_MISSIONS_DIR", async () => {
  const ogRoot = getRepoRoot();
  const dest = fs.mkdtempSync(path.join(os.tmpdir(), "og-gitpf-"));
  fs.mkdirSync(path.join(dest, ".gitagent", "foreman"), { recursive: true });
  fs.mkdirSync(path.join(dest, ".gitagent", "planner"), { recursive: true });
  fs.copyFileSync(
    path.join(ogRoot, ".gitagent", "planner", "MISSION.schema.yaml"),
    path.join(dest, ".gitagent", "planner", "MISSION.schema.yaml"),
  );
  const manifest = {
    schema_version: "0.5.0",
    skills: {
      "ui": {
        trust_threshold: "Tier-1",
        tmvc_roots: [],
        forbidden_zones: [],
      },
    },
    path_risks: {},
    risk_keywords: [],
  };
  fs.writeFileSync(
    path.join(dest, ".gitagent", "foreman", "MANIFEST.json"),
    JSON.stringify(manifest),
    "utf8",
  );
  const missionYaml = `msn_id: MSN-0999
skill_key: ui
gate_command: echo DONE
gate_success_substring: DONE
trace_rows: []
`;
  fs.writeFileSync(path.join(dest, "root-mission.yaml"), missionYaml, "utf8");
  gitInitCommit(dest, "[MSN-0999] bad path", PLANNER_EMAIL);
  const missionAbs = path.join(dest, "root-mission.yaml");
  await withPlannerEnv(async () => {
    await assert.rejects(async () => runTest(assertPlannerMissionProof(dest, missionAbs), PlatformLive), /MISSION_OUTSIDE_MISSIONS_DIR/);
  });
});

