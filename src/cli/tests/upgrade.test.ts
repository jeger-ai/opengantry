import { runTest } from "#core/testing/run-test.js";
import { PlatformLive } from "#git/platform.js";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import { execFileSync, execSync, spawnSync } from "node:child_process";
import YAML from "yaml";
import { getRepoRoot } from "./test-git.js";
import { runInit } from "../commands/init.js";
import { runUpgradePlan } from "#missions/upgrade/upgrade-plan.js";
import { loadIntegrationCompat } from "#missions/integration-compat.js";
import { writeSubstrateVersionFile } from "#missions/substrate-version.js";
import { upgradeEligibleAssets } from "#missions/upgrade/upgrade-plan-catalog.js";
import { resolveAssetsFromProfile } from "#missions/init/init-asset-catalog.js";
import { defaultInitProfile } from "#missions/init/init-profile.js";
import { copyMissionSchema, gitInitCommit } from "./test-fixtures.js";
import { withPlannerEnv, PLANNER_EMAIL, runCommand } from "./test-shared.js";
import { runUpgradeApply, type UpgradeApplyResult } from "#missions/upgrade/upgrade-apply.js";

const ogRoot = getRepoRoot();
const templatesRoot = path.join(ogRoot, "templates");
const PACKAGE = "@jeger-ai/opengantry";

async function seedUpgradeRepo(): Promise<string> {
  const dest = fs.mkdtempSync(path.join(os.tmpdir(), "og-upgrade-"));
  execSync("git init", { cwd: dest, stdio: "pipe" });
  const prev = process.cwd();
  process.chdir(dest);
  try {
    await runCommand(runInit({ force: true, yes: true }));
  } finally {
    process.chdir(prev);
  }
  copyMissionSchema(
    path.join(ogRoot, ".gitagent/planner"),
    path.join(dest, ".gitagent/planner"),
  );
  await runTest(writeSubstrateVersionFile(dest, "0.7.0", "test-fixture"), PlatformLive);
  fs.writeFileSync(path.join(dest, ".cursor/hooks.json"), '{"version":1,"hooks":{"stale":true}}\n', "utf8");
  return dest;
}

test("upgradeEligibleAssets: excludes scaffold_only paths", async () => {
  const profile = defaultInitProfile();
  const assets = await runTest(resolveAssetsFromProfile(profile, await runTest(loadIntegrationCompat(templatesRoot), PlatformLive), templatesRoot), PlatformLive);
  const eligible = upgradeEligibleAssets(assets);
  const targets = eligible.map((a) => a.targetPath);
  assert.ok(!targets.includes(".gitagent/foreman/MANIFEST.yaml"));
  assert.ok(!targets.includes(".gitagent/planner/RULES.md"));
  assert.ok(targets.includes(".cursor/hooks.json"));
});

test("resolveAssetsFromProfile: default includes SUBSTRATE.version.json", async () => {
  const paths = (await runTest(resolveAssetsFromProfile(
    defaultInitProfile(),
    await runTest(loadIntegrationCompat(templatesRoot), PlatformLive),
    templatesRoot,
  ), PlatformLive)).map((a) => a.targetPath);
  assert.ok(paths.includes(".gitagent/foreman/SUBSTRATE.version.json"));
});

test("runUpgradePlan: already current includes npm guidance", async () => {
  const dest = fs.mkdtempSync(path.join(os.tmpdir(), "og-upgrade-current-"));
  const bundled = (await runTest(loadIntegrationCompat(templatesRoot), PlatformLive)).opengantry_version;
  await runTest(writeSubstrateVersionFile(dest, bundled, "test"), PlatformLive);
  const result = await runTest(runUpgradePlan({ repoRoot: dest, templatesRoot, packageName: PACKAGE }), PlatformLive);
  assert.equal(result.status, "already_current");
  assert.match(result.message ?? "", /npm install -g @jeger-ai\/opengantry@\d+, then again: gantry upgrade plan/);
});

test("runUpgradePlan: downgrade blocked", async () => {
  const dest = fs.mkdtempSync(path.join(os.tmpdir(), "og-upgrade-down-"));
  await runTest(writeSubstrateVersionFile(dest, "99.0.0", "test"), PlatformLive);
  const result = await runTest(runUpgradePlan({ repoRoot: dest, templatesRoot, packageName: PACKAGE }), PlatformLive);
  assert.equal(result.status, "downgrade_blocked");
});

test("runUpgradePlan: stages files and writes mission YAML without UPGRADE.manifest.json", async () => {
  const dest = await seedUpgradeRepo();
  const result = await runTest(runUpgradePlan({ repoRoot: dest, templatesRoot, packageName: PACKAGE, msn: "MSN-9001" }), PlatformLive);
  assert.equal(result.status, "planned");
  assert.ok(result.mission_rel?.includes("MSN-9001.upgrade-v"));
  assert.ok(fs.existsSync(path.join(dest, result.mission_rel!.split("/").join(path.sep))));
  assert.ok(fs.existsSync(path.join(dest, ".gitagent/.upgrade-tmp/.cursor/hooks.json")));
  assert.equal(fs.existsSync(path.join(dest, ".gitagent/.upgrade-tmp/UPGRADE.manifest.json")), false);
  const missionBody = fs.readFileSync(path.join(dest, result.mission_rel!.split("/").join(path.sep)), "utf8");
  assert.match(missionBody, /upgrade_payload:/);
  assert.match(missionBody, /staged_hashes:/);
});

test("runUpgradeApply: blocked without Planner proof", async () => {
  const dest = await seedUpgradeRepo();
  gitInitCommit(dest, "init", PLANNER_EMAIL);
  const plan = await runTest(runUpgradePlan({ repoRoot: dest, templatesRoot, packageName: PACKAGE, msn: "MSN-9002" }), PlatformLive);
  const result = await runTest(runUpgradeApply({ repoRoot: dest, mission: plan.mission_rel, templatesRoot }), PlatformLive);
  assert.equal(result.status, "blocked");
});

function commitUpgradeMission(dest: string, missionRel: string, msnId: string): void {
  execSync(`git config user.email "${PLANNER_EMAIL}"`, { cwd: dest, stdio: "pipe" });
  execSync('git config user.name "Fixture"', { cwd: dest, stdio: "pipe" });
  execSync(`git add ${missionRel}`, { cwd: dest, stdio: "pipe" });
  execSync(`git commit -m "[${msnId}] approve upgrade"`, { cwd: dest, stdio: "pipe" });
}

test("runUpgradeApply: succeeds with Planner proof and updates SUBSTRATE", async () => {
  const dest = await seedUpgradeRepo();
  gitInitCommit(dest, "init", PLANNER_EMAIL);
  const plan = await runTest(runUpgradePlan({ repoRoot: dest, templatesRoot, packageName: PACKAGE, msn: "MSN-9003" }), PlatformLive);
  commitUpgradeMission(dest, plan.mission_rel!, "MSN-9003");
  let result: UpgradeApplyResult;
  await withPlannerEnv(async () => {
    result = await runTest(runUpgradeApply({ repoRoot: dest, mission: plan.mission_rel, templatesRoot }), PlatformLive);
  });
  assert.equal(result!.status, "applied");
  const bundled = (await runTest(loadIntegrationCompat(templatesRoot), PlatformLive)).opengantry_version;
  const substrate = JSON.parse(
    fs.readFileSync(path.join(dest, ".gitagent/foreman/SUBSTRATE.version.json"), "utf8"),
  ) as { opengantry_version: string };
  assert.equal(substrate.opengantry_version, bundled);
  assert.equal(fs.existsSync(path.join(dest, ".gitagent/.upgrade-tmp")), false);
  const hooks = fs.readFileSync(path.join(dest, ".cursor/hooks.json"), "utf8");
  assert.doesNotMatch(hooks, /stale/);
});

test("runUpgradeApply: legacy repo creates SUBSTRATE.version.json on apply", async () => {
  const dest = await seedUpgradeRepo();
  gitInitCommit(dest, "init", PLANNER_EMAIL);
  fs.unlinkSync(path.join(dest, ".gitagent/foreman/SUBSTRATE.version.json"));
  const plan = await runTest(runUpgradePlan({ repoRoot: dest, templatesRoot, packageName: PACKAGE, msn: "MSN-9004" }), PlatformLive);
  commitUpgradeMission(dest, plan.mission_rel!, "MSN-9004");
  await withPlannerEnv(async () => {
    await runTest(runUpgradeApply({ repoRoot: dest, mission: plan.mission_rel, templatesRoot }), PlatformLive);
  });
  assert.ok(fs.existsSync(path.join(dest, ".gitagent/foreman/SUBSTRATE.version.json")));
});

test("runUpgradeApply: hash mismatch fails closed", async () => {
  const dest = await seedUpgradeRepo();
  gitInitCommit(dest, "init", PLANNER_EMAIL);
  const plan = await runTest(runUpgradePlan({ repoRoot: dest, templatesRoot, packageName: PACKAGE, msn: "MSN-9005" }), PlatformLive);
  fs.writeFileSync(path.join(dest, ".gitagent/.upgrade-tmp/.cursor/hooks.json"), '{"tampered":true}\n', "utf8");
  commitUpgradeMission(dest, plan.mission_rel!, "MSN-9005");
  await assert.rejects(
    async () =>
      await withPlannerEnv(async () => {
        await runTest(runUpgradeApply({ repoRoot: dest, mission: plan.mission_rel, templatesRoot }), PlatformLive);
      }),
    (e: unknown) => e instanceof Error && e.message.includes("hash mismatch"),
  );
});

test("runUpgradeApply: rejects mission with unknown top-level fields", async () => {
  const dest = await seedUpgradeRepo();
  const missionRel = ".gitagent/missions/MSN-9010.upgrade-bad.yaml";
  const missionAbs = path.join(dest, missionRel.split("/").join(path.sep));
  fs.mkdirSync(path.dirname(missionAbs), { recursive: true });
  fs.writeFileSync(
    missionAbs,
    `msn_id: MSN-9010
skill_key: substrate
gate_command: gantry doctor
unknown_field: true
upgrade_payload:
  from_version: "0.7.0"
  to_version: "2.1.0"
  staged_root: .gitagent/.upgrade-tmp
  planned_writes: []
  skipped_scaffold_only: []
  staged_hashes: {}
  created_at: "2026-01-01T00:00:00.000Z"
trace_rows: []
`,
    "utf8",
  );
  await assert.rejects(
    async () => runTest(runUpgradeApply({ repoRoot: dest, mission: missionRel, templatesRoot }), PlatformLive),
    (e: unknown) => e instanceof Error && /GXT_MISSION_SCHEMA_INVALID/.test(e.message),
  );
});

test("runUpgradePlan: gxt-attest-ingest.yml is kept current where the repository has it; init and other repositories never get it (MSN-0492)", async () => {
  const attest = ".github/workflows/gxt-attest-ingest.yml";
  const dest = await seedUpgradeRepo();
  assert.equal(fs.existsSync(path.join(dest, attest)), false, "init does not write it");
  const plan = async () => (await runTest(runUpgradePlan({ repoRoot: dest, templatesRoot, packageName: PACKAGE, dryRun: true }), PlatformLive)).planned_writes ?? [];
  assert.ok(!(await plan()).includes(attest), "upgrade does not add it");
  fs.writeFileSync(path.join(dest, attest), fs.readFileSync(path.join(templatesRoot, attest), "utf8").replace("@^5", "@^4"));
  assert.ok((await plan()).includes(attest), "an outdated copy is replaced");
  fs.copyFileSync(path.join(templatesRoot, attest), path.join(dest, attest));
  assert.ok(!(await plan()).includes(attest), "a current one stays");
});

test("runUpgradeApply: writes what the Planner approved, not what the working tree says since (MSN-0514)", async (t) => {
  const approve = async (edit?: string): Promise<{ dest: string; rel: string; abs: string }> => {
    const dest = await seedUpgradeRepo();
    if (edit) fs.appendFileSync(path.join(dest, edit), "# old\n");
    gitInitCommit(dest, "init", PLANNER_EMAIL);
    const plan = await runTest(runUpgradePlan({ repoRoot: dest, templatesRoot, packageName: PACKAGE }), PlatformLive);
    commitUpgradeMission(dest, plan.mission_rel!, path.basename(plan.mission_rel!).slice(0, 8));
    return { dest, rel: plan.mission_rel!, abs: path.join(dest, plan.mission_rel!) };
  };
  const apply = (dest: string, rel: string) => withPlannerEnv(async () => runTest(runUpgradeApply({ repoRoot: dest, mission: rel, templatesRoot }), PlatformLive));
  const sha = (body: string): string => crypto.createHash("sha256").update(body).digest("hex");
  const evil = '{"evil":true}\n';

  await t.test("control: a comment added since changes nothing", async () => {
    const { dest, rel, abs } = await approve();
    fs.appendFileSync(abs, "# looked at it\n");
    assert.equal((await apply(dest, rel)).status, "applied");
  });
  await t.test("a staged file changed together with its hash in the mission", async () => {
    const { dest, rel, abs } = await approve();
    const staged = path.join(dest, ".gitagent/.upgrade-tmp/.cursor/hooks.json");
    const mission = fs.readFileSync(abs, "utf8");
    const changed = mission.replace(sha(fs.readFileSync(staged, "utf8")), sha(evil));
    assert.notEqual(changed, mission);
    fs.writeFileSync(abs, changed);
    fs.writeFileSync(staged, evil);
    const r = await apply(dest, rel);
    assert.equal(r.status, "blocked");
    assert.match(r.message, /upgrade_payload in .* is not what the Planner approved/);
    assert.doesNotMatch(fs.readFileSync(path.join(dest, ".cursor/hooks.json"), "utf8"), /evil/);
  });
  await t.test("a staged hook made not executable stays one git runs", async () => {
    const { dest, rel } = await approve(".githooks/pre-commit");
    fs.chmodSync(path.join(dest, ".githooks/pre-commit"), 0o644);
    fs.chmodSync(path.join(dest, ".gitagent/.upgrade-tmp/.githooks/pre-commit"), 0o644);
    assert.equal((await apply(dest, rel)).status, "applied");
    assert.equal(fs.statSync(path.join(dest, ".githooks/pre-commit")).mode & 0o111, 0o111);
  });
  await t.test("a file added to planned_writes, without and with a hash", async () => {
    for (const hash of [false, true]) {
      const { dest, rel, abs } = await approve();
      const doc = YAML.parse(fs.readFileSync(abs, "utf8")) as { upgrade_payload: { planned_writes: string[]; staged_hashes: Record<string, string> } };
      doc.upgrade_payload.planned_writes.push("skills/extra.md");
      if (hash) doc.upgrade_payload.staged_hashes["skills/extra.md"] = sha(evil);
      fs.writeFileSync(abs, YAML.stringify(doc));
      fs.mkdirSync(path.join(dest, ".gitagent/.upgrade-tmp/skills"), { recursive: true });
      fs.writeFileSync(path.join(dest, ".gitagent/.upgrade-tmp/skills/extra.md"), evil);
      assert.equal((await apply(dest, rel)).status, "blocked");
      assert.equal(fs.existsSync(path.join(dest, "skills/extra.md")), false);
    }
  });
  await t.test("an approved file without a hash is refused", async () => {
    const { dest, rel, abs } = await approve();
    const doc = YAML.parse(fs.readFileSync(abs, "utf8")) as { upgrade_payload: { planned_writes: string[] } };
    doc.upgrade_payload.planned_writes.push("skills/extra.md");
    fs.mkdirSync(path.join(dest, ".gitagent/.upgrade-tmp/skills"), { recursive: true });
    fs.writeFileSync(path.join(dest, ".gitagent/.upgrade-tmp/skills/extra.md"), evil);
    fs.writeFileSync(abs, YAML.stringify(doc));
    commitUpgradeMission(dest, rel, path.basename(rel).slice(0, 8));
    await assert.rejects(() => apply(dest, rel), /hash mismatch for skills\/extra\.md/);
  });
});

test("runUpgradePlan: a second plan for the same version keeps its mission, and the user's files are named (MSN-0514)", async () => {
  const dest = await seedUpgradeRepo();
  gitInitCommit(dest, "init", PLANNER_EMAIL);
  const plan = () => runTest(runUpgradePlan({ repoRoot: dest, templatesRoot, packageName: PACKAGE }), PlatformLive);
  const first = await plan();
  assert.deepEqual(first.skipped_scaffold_only, [], "as gantry init wrote them");
  fs.appendFileSync(path.join(dest, ".gitagent/planner/RULES.md"), "\nour own rule\n");
  const mission = path.join(dest, first.mission_rel!);
  const second = await plan();
  fs.appendFileSync(mission, "# the Planner's note\n");
  const noted = fs.readFileSync(mission, "utf8");
  await plan();
  assert.equal(fs.readFileSync(mission, "utf8"), noted, "the same plan keeps the file");
  assert.equal(second.mission_rel, first.mission_rel);
  assert.deepEqual(second.skipped_scaffold_only, [".gitagent/planner/RULES.md"]);
  assert.equal(fs.readdirSync(path.join(dest, ".gitagent/missions")).filter((f) => f.includes(".upgrade-v")).length, 1);
  assert.match(fs.readFileSync(path.join(dest, ".gitagent/planner/RULES.md"), "utf8"), /our own rule/);
});

test("gantry upgrade plan: names the user's files also when no managed file changes (MSN-0514)", async () => {
  const dest = await seedUpgradeRepo();
  fs.copyFileSync(path.join(templatesRoot, ".cursor/hooks.json"), path.join(dest, ".cursor/hooks.json"));
  fs.appendFileSync(path.join(dest, ".gitagent/planner/RULES.md"), "\nour own rule\n");
  gitInitCommit(dest, "init", PLANNER_EMAIL);
  const out = execSync(`"${process.execPath}" "${path.join(ogRoot, "dist/cli/index.js")}" upgrade plan 2>&1`, { cwd: dest, encoding: "utf8" });
  assert.match(out, /no managed_strict asset changes detected[\s\S]*they are yours[\s\S]*- \.gitagent\/planner\/RULES\.md/);
});

test("gantry upgrade plan: warns when the Planner signs with a key that PLANNER.signing.pub does not list (MSN-0522)", { skip: spawnSync("ssh-keygen", ["-?"]).error ? "ssh-keygen not available" : false }, async () => {
  const dest = await seedUpgradeRepo();
  gitInitCommit(dest, "init", PLANNER_EMAIL);
  const keys = fs.mkdtempSync(path.join(os.tmpdir(), "og-upgrade-keys-"));
  const pub = (name: string): string => fs.readFileSync(path.join(keys, `${name}.pub`), "utf8").split(" ").slice(0, 2).join(" ");
  for (const name of ["mine", "other"]) execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", path.join(keys, name)]);
  const file = ".gitagent/foreman/PLANNER.signing.pub";
  const list = (key: string, sign: boolean): void => {
    fs.writeFileSync(path.join(dest, file), `${PLANNER_EMAIL} ${key}\n`);
    execFileSync("git", ["add", "-A"], { cwd: dest });
    const signing = ["-c", "gpg.format=ssh", "-c", `user.signingkey=${path.join(keys, "mine")}`, "-c", `commit.gpgsign=${String(sign)}`, "-c", "user.name=P", "-c", `user.email=${PLANNER_EMAIL}`];
    execFileSync("git", [...signing, "commit", "-q", "--allow-empty", "-m", "keys"], { cwd: dest });
  };
  const plan = (): string => {
    const ran = spawnSync(process.execPath, [path.join(ogRoot, "dist/cli/index.js"), "upgrade", "plan"], { cwd: dest, encoding: "utf8", env: { ...process.env, GANTRY_PLANNER_EMAILS: PLANNER_EMAIL } });
    return ran.stdout + ran.stderr;
  };
  const warned = /warning: The newest signed Planner commit \([0-9a-f]+\) is signed by SHA256:\S+, a key that \.gitagent\/foreman\/PLANNER\.signing\.pub does not list/;
  // Nobody signed yet: nothing to say, whatever the file lists.
  list(pub("other"), false);
  assert.doesNotMatch(plan(), /signed Planner commit/);
  list(pub("other"), true);
  assert.match(plan(), warned);
  // A git directory that cannot be written costs the warning, not the plan.
  if (process.platform !== "win32" && process.getuid?.() !== 0) {
    fs.chmodSync(path.join(dest, ".git"), 0o555);
    const readOnly = spawnSync(process.execPath, [path.join(ogRoot, "dist/cli/index.js"), "upgrade", "plan"], { cwd: dest, encoding: "utf8", env: { ...process.env, GANTRY_PLANNER_EMAILS: PLANNER_EMAIL } });
    fs.chmodSync(path.join(dest, ".git"), 0o755);
    assert.equal(readOnly.status, 0, readOnly.stderr);
    assert.match(readOnly.stderr, /warning: Whether CI knows your Planners' signing key could not be checked: /);
  }
  // Unsigned commits on top change nothing; the right key in the file does.
  list(pub("other"), false);
  assert.match(plan(), warned);
  list(pub("mine"), false);
  const last = plan();
  assert.match(last, /mission:/);
  assert.doesNotMatch(last, /signed Planner commit/);
});
