/**
 * MSN-0491 (#400 S6.4, G12): a repository that `gantry init --yes` of 4.1.0 left (test/fixtures/adopter-4.1.0) moves to
 * this version in the documented order: plan and apply run through npx while 4.1.0 is still installed, the Planner
 * commits the mission under the 4.1.0 hooks, 5 is installed, the upgrade is committed under the new hooks. An apply that
 * ends between the files and the pin is finished by running it again.
 *
 * The first test installs 4.1.0 and this build's dependencies from the npm registry and fails without it (owner
 * decision, 2026-12-22): an upgrade that was not tested is not a passed one.
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile, spawnSync } from "node:child_process";
import { promisify } from "node:util";
import { pathToFileURL } from "node:url";
import { runTest } from "#core/testing/run-test.js";
import { PlatformLive } from "#git/platform.js";
import { resolveAssetsFromProfile } from "#missions/init/init-asset-catalog.js";
import { planInitAssets } from "#missions/init/init-plan.js";
import { loadIntegrationCompat } from "#missions/integration-compat.js";
import { crossesMajor, npmSpec, upgradeCommand } from "#missions/substrate-version.js";
import { inferInitProfileFromRepo, upgradeEligibleAssets } from "#missions/upgrade/upgrade-plan-catalog.js";
import { CLI_VERSION } from "../version.gen.js";
import { getRepoRoot } from "./test-git.js";

const ROOT = getRepoRoot();
const TEMPLATES = path.join(ROOT, "templates");
const CLI = path.join(ROOT, "dist", "cli", "index.js");
const FOUR = "4.1.0";
const PLANNER = "planner@fixture.test";
const PIN = ".gitagent/foreman/SUBSTRATE.version.json";
const STAGED = ".gitagent/.upgrade-tmp";

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "og-upgrade-4-5-")));
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

interface Ran {
  status: number | null;
  signal: NodeJS.Signals | null;
  out: string;
}

/** The environment of an adopter's shell: no git, gantry or npm settings of this one, and `bin` first on PATH. */
function shell(bin: string | null): NodeJS.ProcessEnv {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(GIT_|GANTRY_|npm_|NODE_OPTIONS)/i.test(k)));
  const dirs = [bin, path.dirname(process.execPath), "/usr/local/bin", "/usr/bin", "/bin"].filter((d) => d !== null);
  return { ...env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: os.devNull, NO_COLOR: "1", PATH: dirs.join(path.delimiter) };
}

function ran(cwd: string, env: NodeJS.ProcessEnv, command: string, ...args: string[]): Ran {
  const r = spawnSync(command, args, { cwd, env, encoding: "utf8", timeout: 120_000, killSignal: "SIGKILL" });
  return { status: r.status, signal: r.signal, out: `${r.stdout}${r.stderr}` };
}
function ok(cwd: string, env: NodeJS.ProcessEnv, command: string, ...args: string[]): string {
  const r = ran(cwd, env, command, ...args);
  assert.equal(r.status, 0, `${command} ${args.join(" ")}: ${r.out}`);
  return r.out;
}

/** The 4.1.0 adopter repository, committed, with its hooks on and the Planner on the local allowlist. */
function adopter(name: string): string {
  const repo = path.join(tmp, name);
  fs.cpSync(path.join(ROOT, "test", "fixtures", `adopter-${FOUR}`), repo, { recursive: true });
  const env = shell(null);
  ok(repo, env, "git", "init", "-q", "-b", "main");
  for (const [k, v] of [["user.email", PLANNER], ["user.name", "Planner"], ["commit.gpgsign", "false"]] as const) ok(repo, env, "git", "config", k, v);
  ok(repo, env, "git", "add", "-A");
  ok(repo, env, "git", "commit", "-qm", "adopt 4.1.0");
  ok(repo, env, process.execPath, CLI, "planner", "set", PLANNER);
  return repo;
}

const missionOf = (repo: string): string => {
  const found = fs.readdirSync(path.join(repo, ".gitagent", "missions")).filter((f) => f.includes("upgrade-v"));
  assert.equal(found.length, 1, "one upgrade mission");
  return `.gitagent/missions/${found[0]!}`;
};
const pinOf = (repo: string): string => (JSON.parse(fs.readFileSync(path.join(repo, PIN), "utf8")) as { opengantry_version: string }).opengantry_version;

/** The upgraded tree: the pin, every managed file this version's, no staging left, and no file that lost a mode bit. */
async function assertUpgraded(repo: string): Promise<void> {
  assert.equal(pinOf(repo), CLI_VERSION);
  assert.equal(fs.existsSync(path.join(repo, STAGED)), false, "the staged files are gone");
  const assets = await runTest(
    resolveAssetsFromProfile(await runTest(inferInitProfileFromRepo(repo, TEMPLATES), PlatformLive), await runTest(loadIntegrationCompat(TEMPLATES), PlatformLive), TEMPLATES),
    PlatformLive,
  );
  const plan = await runTest(planInitAssets(upgradeEligibleAssets(assets), TEMPLATES, repo, true), PlatformLive);
  assert.ok(plan.ok);
  assert.deepEqual(plan.writes.map((w) => path.relative(repo, w.absoluteTarget)), [], "every managed file is this version's");
  assert.ok(plan.unchanged.length > 5, "the check saw the managed files");
  const installs = [...fs.readFileSync(path.join(repo, ".github/workflows/gxt-validate.yml"), "utf8").matchAll(/@jeger-ai\/opengantry@(\S+)/g)].map((m) => m[1]);
  assert.deepEqual(installs, ["^5", "^5", "^5"], "CI installs the new major");
  const hooks = fs.readdirSync(path.join(repo, ".githooks"));
  assert.deepEqual(hooks.sort(), ["post-checkout", "pre-commit", "pre-push"]);
  for (const h of hooks) assert.ok(fs.statSync(path.join(repo, ".githooks", h)).mode & 0o100, `${h} is executable`);
}


const run = promisify(execFile);
const globalInstall = (prefix: string, ...what: string[]) =>
  run("npm", ["install", "-g", "--prefix", prefix, "--ignore-scripts", "--no-audit", "--no-fund", ...what], { cwd: tmp, env: shell(null) });

test("G12: 4.1.0 to 5 through npx, with the Planner commit under the 4.1.0 hooks and the upgrade commit under the new ones", async () => {
  const pack = path.join(tmp, "pack");
  fs.mkdirSync(pack);
  await run("npm", ["pack", "--silent", "--ignore-scripts", "--pack-destination", pack], { cwd: ROOT, env: shell(null) });
  const tarball = path.join(pack, fs.readdirSync(pack)[0]!);
  const [four, five] = [path.join(tmp, "four"), path.join(tmp, "five")];
  await Promise.all([globalInstall(four, "--before=2026-11-26", `@jeger-ai/opengantry@${FOUR}`), globalInstall(five, tarball)]);
  const with4 = shell(path.join(four, "bin"));
  const with5 = shell(path.join(five, "bin"));

  const repo = adopter("adopter");
  ok(repo, with4, "git", "config", "core.hooksPath", ".githooks");
  assert.equal(ok(repo, with4, "gantry", "--version").trim(), FOUR);
  // npx picks the command named after the package: `opengantry`.
  const npx = (...args: string[]) => ok(repo, with4, "npx", "-y", `file:${tarball}`, ...args);

  // 1. The plan, with 4.1.0 installed. It names the npx call for apply, not the installed gantry.
  const planned = npx("upgrade", "plan", "--stage");
  const mission = missionOf(repo);
  assert.ok(planned.includes(`After Planner commit: npx -y ${npmSpec(CLI_VERSION)} upgrade apply --mission ${mission}`), planned);
  assert.equal(pinOf(repo), FOUR);

  // 2. The mission is valid for 4.1.0, and its hooks accept the Planner's commit.
  ok(repo, with4, "gantry", "mission", "validate", "--file", mission);
  ok(repo, with4, "git", "add", mission);
  ok(repo, with4, "git", "commit", "-m", "[MSN-9000] approve substrate upgrade");

  // 3. Apply: the files, then the pin; the next step is the install.
  const applied = npx("upgrade", "apply", "--mission", mission);
  assert.ok(applied.includes(`Next: npm install -g ${npmSpec(CLI_VERSION)} (the hooks now refuse 4.x), then commit the upgrade`), applied);
  await assertUpgraded(repo);

  // A commit before the install is refused by the new hook, which names the install.
  ok(repo, with4, "git", "add", "-A");
  const early = ran(repo, with4, "git", "commit", "-m", "[MSN-9000] apply substrate upgrade");
  assert.equal(early.status, 1, early.out);
  assert.ok(early.out.includes(`reports version '${FOUR}'`) && early.out.includes(`install: npm install -g ${npmSpec(CLI_VERSION)}`), early.out);
  assert.doesNotMatch(early.out, /upgrade plan/, "4.1.0 is not a later major");

  // 4 and 5. With 5 installed the hooks accept the commit and the push, and doctor has nothing to say.
  ok(repo, with5, "git", "commit", "-m", "[MSN-9000] apply substrate upgrade");
  assert.doesNotMatch(ok(repo, with5, "git", "show", "--summary", "HEAD"), /mode change/, "no file changed its mode");
  const doctor = JSON.parse(ok(repo, with5, "gantry", "doctor", "--json")) as { exit_code: number; lines: { level: string; message: string }[] };
  assert.equal(doctor.exit_code, 0);
  assert.deepEqual(doctor.lines.filter((l) => l.level !== "ok"), []);

  // 6. The run record is the evidence CI asks for (MSN-0508).
  assert.ok(applied.includes(`gantry verify --mission ${mission} --record`), applied);
  ok(repo, with5, "gantry", "verify", "--mission", mission, "--record");
  ok(repo, with5, "git", "add", ".gitagent/runs/MSN-9000.json");
  ok(repo, with5, "git", "commit", "-qm", "[MSN-9000] Run record");
  assert.match(ok(repo, with5, "gantry", "ci", "verify-missions", "--base", "HEAD~3", "--head", "HEAD"), /verify-missions OK \(1 mission/);
  const remote = path.join(tmp, "remote.git");
  ok(tmp, with5, "git", "init", "-q", "--bare", remote);
  ok(repo, with5, "git", "remote", "add", "origin", remote);
  ok(repo, with5, "git", "push", "-q", "origin", "main");
  assert.equal(ran(repo, with4, "git", "commit", "--allow-empty", "-m", "[MSN-9000] with 4.1.0 again").status, 1, "4.1.0 stays refused");
});

/** An adopter repository whose upgrade is planned and approved, ready for apply. */
function approved(name: string): { repo: string; apply: (nodeArgs?: string[]) => Ran } {
  const repo = adopter(name);
  const env = shell(null);
  ok(repo, env, process.execPath, CLI, "upgrade", "plan", "--stage");
  const mission = missionOf(repo);
  ok(repo, env, "git", "add", mission);
  ok(repo, env, "git", "commit", "-qm", "[MSN-9000] approve substrate upgrade");
  return { repo, apply: (nodeArgs = []) => ran(repo, env, process.execPath, ...nodeArgs, CLI, "upgrade", "apply", "--mission", mission) };
}

/** What a cut-short apply leaves: the new files under the old pin, and the staged files to finish with. */
function assertHalfway(repo: string): void {
  assert.equal(pinOf(repo), FOUR, "the pin is written last");
  assert.ok(fs.existsSync(path.join(repo, STAGED)), "the staged files stay");
  assert.equal(fs.readFileSync(path.join(repo, ".githooks/pre-commit"), "utf8"), fs.readFileSync(path.join(TEMPLATES, ".githooks/pre-commit"), "utf8"), "the files were written");
  const again = ran(repo, shell(null), process.execPath, CLI, "upgrade", "plan", "--stage");
  assert.equal(again.status, 0, again.out);
  assert.ok(again.out.includes(`Finish it: npx -y ${npmSpec(CLI_VERSION)} upgrade apply --mission`), again.out);
}

for (const signal of ["SIGINT", "SIGKILL"] as const) {
  test(`G12: ${signal} between the files and the pin; a second apply finishes the upgrade`, { skip: process.platform === "win32" }, async () => {
    const { repo, apply } = approved(`cut-${signal}`);
    // The process signals itself when it opens the pin's temporary file; the open answers half a second later, when the
    // signal has arrived. The patch loads before the platform layer, which binds fs.open when it loads.
    const preload = path.join(tmp, `cut-${signal}.mjs`);
    fs.writeFileSync(
      preload,
      `import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
const open = fs.open;
fs.open = (file, ...rest) => {
  if (!String(file).includes("SUBSTRATE.version.json")) return open(file, ...rest);
  process.kill(process.pid, "${signal}");
  setTimeout(() => open(file, ...rest), 500);
};
syncBuiltinESMExports();
`,
    );
    const cut = apply(["--import", pathToFileURL(preload).href]);
    assert.equal(cut.signal ?? (cut.status === 130 ? "SIGINT" : cut.status), signal, `ended by ${signal}: ${String(cut.status)} ${String(cut.signal)} ${cut.out}`);
    assertHalfway(repo);
    const second = apply();
    assert.equal(second.status, 0, second.out);
    await assertUpgraded(repo);
  });
}

test("G12: a pin that cannot be written fails the apply; a second one finishes the upgrade", { skip: process.platform === "win32" || process.getuid?.() === 0 }, async () => {
  const { repo, apply } = approved("denied");
  const foreman = path.join(repo, ".gitagent", "foreman");
  fs.chmodSync(foreman, 0o555);
  try {
    const failed = apply();
    assert.equal(failed.status, 2, failed.out);
    assert.match(failed.out, /EACCES/);
    assertHalfway(repo);
  } finally {
    fs.chmodSync(foreman, 0o755);
  }
  const second = apply();
  assert.equal(second.status, 0, second.out);
  await assertUpgraded(repo);
});

test("the upgrade's commands: npx with the major for a new one, the exact version of a prerelease, the installed gantry inside a major", () => {
  assert.equal(npmSpec("5.2.0"), "@jeger-ai/opengantry@5");
  assert.equal(npmSpec("5.0.0-next.1"), "@jeger-ai/opengantry@5.0.0-next.1");
  assert.equal(upgradeCommand("4.1.0", "5.0.0"), "npx -y @jeger-ai/opengantry@5 upgrade");
  assert.equal(upgradeCommand("5.0.0", "5.1.0"), "gantry upgrade");
  assert.deepEqual([crossesMajor("4.1.0", "5.0.0-next.1"), crossesMajor("5.0.0", "5.1.0"), crossesMajor("0.0.0", "5.0.0")], [true, false, false], "a repository without a pin has no major to leave");
});
