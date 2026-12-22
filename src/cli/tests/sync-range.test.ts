// MSN-0432: a merge that brings the default branch into an integration branch (main into release/5.0) is judged on its
// own commits. Commits main already holds were verified there; main's missions are not verified again; a merge's
// hand-resolved files are reported; with no remote-tracking default branch every range is judged as before.
import { runTest } from "#core/testing/run-test.js";
import { PlatformLive } from "#git/platform.js";
import { runBridgeSync } from "#core/run-bridge.js";
import { bridgePlatform } from "#git/bridge-platform.js";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { gitChildEnv } from "#git/git-env.js";
import { missionsForRange } from "#missions/ci-checks.js";
import { pathsChangedByUnpushedCommits } from "#missions/git/git-hooks.js";
import { loadManifestEffect } from "#missions/manifest.js";
import { discoverChangedMissions } from "#missions/mission-changed.js";
import { writeManifest } from "./test-fixtures.js";
import { PLANNER_EMAIL } from "./test-shared.js";

function git(dir: string, ...args: string[]): string {
  const r = spawnSync("git", ["-C", dir, ...args], { encoding: "utf8", env: gitChildEnv() });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
}

function write(dir: string, rel: string, text: string): void {
  fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  fs.writeFileSync(path.join(dir, rel), text, "utf8");
}

function commit(dir: string, subject: string): string {
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", subject);
  return git(dir, "rev-parse", "HEAD");
}

const missionRel = (msn: string) => `.gitagent/missions/${msn}.work.yaml`;

/** A mission file and a change under src/ (an MSN-enforced root), committed as `[msn]`. */
function missionCommit(dir: string, msn: string, file: string): string {
  write(dir, missionRel(msn), `msn_id: ${msn}\nskill_key: app\ngate_command: echo OK\ngate_success_substring: OK\ntrace_rows: []\n`);
  write(dir, `src/${file}`, `${msn}\n`);
  return commit(dir, `[${msn}] work`);
}

/**
 * origin with main and release; main moves on with [MSN-0001] and [MSN-0005], release with [MSN-0002]; the work clone's `sync`
 * branch merges main into release. With `remote: false` the clone has no remote-tracking branches at all.
 */
function syncRepo(opts: { remote?: boolean; conflict?: boolean } = {}) {
  const top = fs.mkdtempSync(path.join(os.tmpdir(), "og-sync-range-"));
  const dir = path.join(top, "work");
  fs.mkdirSync(dir);
  git(dir, "init", "-q", "-b", "main");
  git(dir, "config", "user.email", PLANNER_EMAIL);
  git(dir, "config", "user.name", "Fixture");
  writeManifest(dir, { app: { trust_threshold: "Tier-2", tmvc_roots: ["src/"], forbidden_zones: [] } });
  write(dir, "src/shared.txt", "one\n");
  commit(dir, "init");
  git(dir, "checkout", "-q", "-b", "release");
  missionCommit(dir, "MSN-0002", "release.txt");
  if (opts.conflict) write(dir, "src/shared.txt", "release\n");
  if (opts.conflict) commit(dir, "[MSN-0002] shared");
  const release = git(dir, "rev-parse", "HEAD");
  git(dir, "checkout", "-q", "main");
  missionCommit(dir, "MSN-0001", "main.txt");
  missionCommit(dir, "MSN-0005", "main2.txt");
  if (opts.conflict) write(dir, "src/shared.txt", "main\n");
  if (opts.conflict) commit(dir, "[MSN-0001] shared");
  if (opts.remote !== false) {
    const origin = path.join(top, "origin.git");
    spawnSync("git", ["init", "-q", "--bare", origin], { env: gitChildEnv() });
    git(dir, "remote", "add", "origin", origin);
    git(dir, "push", "-q", "origin", "main", "release");
  }
  git(dir, "checkout", "-q", "-b", "sync", "release");
  const merged = spawnSync("git", ["-C", dir, "merge", "-q", "--no-edit", "main"], { encoding: "utf8", env: gitChildEnv() });
  if (opts.conflict) {
    assert.notEqual(merged.status, 0, "the fixture merge conflicts");
    write(dir, "src/shared.txt", "resolved\n");
    git(dir, "add", "-A");
    git(dir, "commit", "-q", "--no-edit");
  } else {
    assert.equal(merged.status, 0, merged.stderr);
  }
  return { dir, release };
}

test("MSN-0432: a sync range passes ci verify-missions and verifies none of main's missions", async () => {
  const { dir, release } = syncRepo();
  const head = git(dir, "rev-parse", "HEAD");
  const changed = runBridgeSync(discoverChangedMissions(dir, { baseRef: release, headRef: head }), bridgePlatform());
  assert.equal(changed.kind, "ok");
  if (changed.kind === "ok") assert.deepEqual(changed.missions, []);
  const outcome = runBridgeSync(missionsForRange(dir, await runTest(loadManifestEffect(dir), PlatformLive), release, head), bridgePlatform());
  assert.equal(outcome.kind, "none");
  if (outcome.kind === "none") {
    assert.match(outcome.message, /^sync range: /);
  }
  assert.match(outcome.report?.[0] ?? "", /equals git's automatic merge of its parents$/);
});

test("MSN-0432: a hand-resolved file in the sync merge is named in the report, with git's own conflicts", async () => {
  const { dir, release } = syncRepo({ conflict: true });
  const outcome = runBridgeSync(missionsForRange(dir, await runTest(loadManifestEffect(dir), PlatformLive), release, git(dir, "rev-parse", "HEAD")), bridgePlatform());
  assert.equal(outcome.kind, "none");
  assert.match(outcome.report?.[0] ?? "", /differs from git's automatic merge in: src\/shared\.txt; git's merge conflicted in: src\/shared\.txt$/);
});

test("MSN-0432: a sync range with a commit of its own verifies that mission only", async () => {
  const { dir, release } = syncRepo();
  missionCommit(dir, "MSN-0003", "own.txt");
  const outcome = runBridgeSync(missionsForRange(dir, await runTest(loadManifestEffect(dir), PlatformLive), release, git(dir, "rev-parse", "HEAD")), bridgePlatform());
  assert.equal(outcome.kind, "verify");
  if (outcome.kind === "verify") assert.deepEqual(outcome.missions, [missionRel("MSN-0003")]);
  assert.equal(outcome.report?.length, 1);
  assert.match(outcome.report?.[0] ?? "", /equals git's automatic merge of its parents$/);
});

test("MSN-0432: ci verify-missions prints the merge report when it also verifies a mission of the range's own", () => {
  const { dir, release } = syncRepo();
  missionCommit(dir, "MSN-0003", "own.txt");
  const cli = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "index.js");
  const r = spawnSync(process.execPath, [cli, "ci", "verify-missions", "--base", release, "--head", "HEAD"], { cwd: dir, encoding: "utf8", env: gitChildEnv() });
  assert.match(`${r.stdout}${r.stderr}`, /the range's own merges \(MSN-0432\)\n {2}merge [0-9a-f]{12} equals git's automatic merge/);
  assert.match(`${r.stdout}${r.stderr}`, /verify --mission \.gitagent\/missions\/MSN-0003\.work\.yaml/);
});

test("MSN-0432: a range into main is judged as before, with no merge report, even when it merges main", async () => {
  const { dir } = syncRepo();
  git(dir, "checkout", "-q", "-b", "feature", "main~1");
  missionCommit(dir, "MSN-0006", "feature.txt");
  git(dir, "merge", "-q", "--no-edit", "main");
  const outcome = runBridgeSync(missionsForRange(dir, await runTest(loadManifestEffect(dir), PlatformLive), git(dir, "rev-parse", "origin/main"), git(dir, "rev-parse", "HEAD")), bridgePlatform());
  assert.deepEqual(outcome, { kind: "verify", missions: [missionRel("MSN-0006")] });
});

test("MSN-0432: a sync merge followed by an untagged commit keeps the merge report whatever the verdict", async () => {
  const { dir, release } = syncRepo();
  write(dir, "docs/note.md", "note\n");
  commit(dir, "docs: a note");
  const outcome = runBridgeSync(missionsForRange(dir, await runTest(loadManifestEffect(dir), PlatformLive), release, git(dir, "rev-parse", "HEAD")), bridgePlatform());
  assert.notEqual(outcome.kind, "verify");
  assert.equal(outcome.report?.length, 1);
  assert.match(outcome.report?.[0] ?? "", /equals git's automatic merge of its parents$/);
});

test("MSN-0432: a range into main whose head main has since reached still verifies its mission", async () => {
  const { dir } = syncRepo();
  git(dir, "checkout", "-q", "main");
  const base = git(dir, "rev-parse", "HEAD");
  const head = missionCommit(dir, "MSN-0006", "later.txt");
  git(dir, "push", "-q", "origin", "main");
  assert.deepEqual(runBridgeSync(missionsForRange(dir, await runTest(loadManifestEffect(dir), PlatformLive), base, head), bridgePlatform()), { kind: "verify", missions: [missionRel("MSN-0006")] });
});

test("MSN-0432: two missions of the branch's own in one range are still contamination", async () => {
  const { dir, release } = syncRepo();
  missionCommit(dir, "MSN-0003", "own.txt");
  missionCommit(dir, "MSN-0004", "own2.txt");
  const outcome = runBridgeSync(missionsForRange(dir, await runTest(loadManifestEffect(dir), PlatformLive), release, git(dir, "rev-parse", "HEAD")), bridgePlatform());
  assert.equal(outcome.kind, "fail");
  if (outcome.kind === "fail") assert.match(outcome.message, /contamination: .*\[MSN-0003\], \[MSN-0004\]/);
});

test("MSN-0432: a mission file from main edited on the branch is verified, not skipped", async () => {
  const { dir, release } = syncRepo();
  write(dir, missionRel("MSN-0001"), `${fs.readFileSync(path.join(dir, missionRel("MSN-0001")), "utf8")}# amended\n`);
  commit(dir, "[MSN-0001] amend on the branch");
  const outcome = runBridgeSync(missionsForRange(dir, await runTest(loadManifestEffect(dir), PlatformLive), release, git(dir, "rev-parse", "HEAD")), bridgePlatform());
  assert.equal(outcome.kind, "verify");
  if (outcome.kind === "verify") assert.deepEqual(outcome.missions, [missionRel("MSN-0001")]);
});

test("MSN-0432: with no remote-tracking default branch the sync range is judged as before (contamination)", async () => {
  const { dir, release } = syncRepo({ remote: false });
  const outcome = runBridgeSync(missionsForRange(dir, await runTest(loadManifestEffect(dir), PlatformLive), release, git(dir, "rev-parse", "HEAD")), bridgePlatform());
  assert.equal(outcome.kind, "fail");
  if (outcome.kind === "fail") assert.match(outcome.message, /contamination: .*\[MSN-0001\], \[MSN-0005\]/);
});

test("MSN-0432: pre-push judges only what unpushed commits change; null without a remote-tracking branch", () => {
  const { dir } = syncRepo();
  assert.deepEqual([...(runBridgeSync(pathsChangedByUnpushedCommits(dir, "HEAD", "origin"), bridgePlatform()) ?? ["null"])], [], "a clean sync merge changes nothing of its own");
  missionCommit(dir, "MSN-0003", "own.txt");
  assert.deepEqual([...(runBridgeSync(pathsChangedByUnpushedCommits(dir, "HEAD", "origin"), bridgePlatform()) ?? [])].sort(), [missionRel("MSN-0003"), "src/own.txt"]);
  const bare = syncRepo({ remote: false });
  assert.equal(runBridgeSync(pathsChangedByUnpushedCommits(bare.dir, "HEAD", "origin"), bridgePlatform()), null);
});
