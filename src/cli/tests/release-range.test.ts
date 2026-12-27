// MSN-0494 (#400 S6.8): a release branch merged into the default branch carries many missions. Each merge on its
// first-parent line is judged alone: one Planner-stamped mission with a passing run record of the code it merged.
import { runTest } from "#core/testing/run-test.js";
import { PlatformLive } from "#git/platform.js";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { gitChildEnv } from "#git/git-env.js";
import { missionsForRange } from "#missions/ci-checks.js";
import { loadManifestEffect } from "#missions/manifest.js";
import { discoverChangedMissions } from "#missions/mission-changed.js";
import { writeManifest } from "./test-fixtures.js";
import { OTHER_EMAIL, PLANNER_EMAIL, withPlannerEnv } from "./test-shared.js";

function git(dir: string, ...args: string[]): string {
  const r = spawnSync("git", ["-C", dir, ...args], { encoding: "utf8", env: gitChildEnv() });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
}
function write(dir: string, rel: string, text: string): void {
  fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  fs.writeFileSync(path.join(dir, rel), text, "utf8");
}
function commit(dir: string, subject: string, author = PLANNER_EMAIL): string {
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", subject, `--author=Fixture <${author}>`);
  return git(dir, "rev-parse", "HEAD");
}
const missionRel = (msn: string) => `.gitagent/missions/${msn}.work.yaml`;

interface PullRequest {
  /** Changes the run record before it is committed; null writes none. */
  record?: ((r: Record<string, unknown>) => Record<string, unknown>) | null;
  /** Runs on the mission branch after the record is committed. */
  after?: (dir: string) => void;
  /** Runs in the merge before it is committed. */
  edit?: (dir: string) => void;
  author?: string;
  /** The msn_id in the mission file, when it is not the file's own. */
  declares?: string;
  /** One more file of the work commit. */
  also?: string;
}

/** One pull request into release/9.0: mission and work, run record, merge commit. */
function pullRequest(dir: string, msn: string, pr: PullRequest = {}): void {
  git(dir, "checkout", "-q", "-b", `pr-${msn}`, "release/9.0");
  write(dir, missionRel(msn), `msn_id: ${pr.declares ?? msn}\nskill_key: app\ngate_command: echo OK\ngate_success_substring: OK\ntrace_rows: []\n`);
  write(dir, `src/${msn}.txt`, `${msn}\n`);
  if (pr.also) write(dir, pr.also, "mine\n");
  const head = commit(dir, `[${msn}] work`, pr.author);
  if (pr.record !== null) {
    const record = { schema: "opengantry.run-record.v1", kind: "verify", msn_id: msn, mission_path: missionRel(msn), head, tree: git(dir, "rev-parse", `${head}^{tree}`), checks: [{ name: "gate", exit: 0 }], status: "PASS" };
    write(dir, `.gitagent/runs/${msn}.json`, `${JSON.stringify((pr.record ?? ((r) => r))(record), null, 2)}\n`);
    commit(dir, `[${msn}] Run record.`);
  }
  pr.after?.(dir);
  git(dir, "checkout", "-q", "release/9.0");
  git(dir, "merge", "-q", "--no-ff", "--no-commit", `pr-${msn}`);
  pr.edit?.(dir);
  commit(dir, `Merge pull request from pr-${msn}`);
}

/** MSN-0002 and the release branch both add src/MSN-0002.txt; the merge commits git's tree with the conflict markers. */
function conflicted(dir: string): void {
  pullRequest(dir, "MSN-0002");
  const pr = git(dir, "rev-parse", "pr-MSN-0002");
  git(dir, "reset", "-q", "--hard", "HEAD~1");
  pullRequest(dir, "MSN-0004", { also: "src/MSN-0002.txt" });
  const tree = spawnSync("git", ["merge-tree", "--write-tree", "--no-messages", "HEAD", pr], { cwd: dir, env: gitChildEnv(), encoding: "utf8" });
  assert.equal(tree.status, 1, "git reports a conflict");
  git(dir, "reset", "-q", "--hard", git(dir, "commit-tree", tree.stdout.split("\n")[0]!, "-p", "HEAD", "-p", pr, "-m", "Merge pull request from pr-MSN-0002"));
}

/** A second pull request for MSN-0001 that changes its mission file, by `author`, with a record of its own. */
function followUp(dir: string, author: string, rename?: string): void {
  git(dir, "checkout", "-q", "-b", "pr-follow-up", "release/9.0");
  const rel = rename ? `.gitagent/missions/MSN-0001.${rename}.yaml` : missionRel("MSN-0001");
  if (rename) git(dir, "mv", missionRel("MSN-0001"), rel);
  fs.appendFileSync(path.join(dir, rel), "# more\n");
  const head = commit(dir, "[MSN-0001] more", author);
  write(dir, ".gitagent/runs/MSN-0001.json", JSON.stringify({ schema: "opengantry.run-record.v1", kind: "verify", msn_id: "MSN-0001", mission_path: rel, head, tree: git(dir, "rev-parse", `${head}^{tree}`), checks: [{ name: "gate", exit: 0 }], status: "PASS" }));
  commit(dir, "[MSN-0001] Run record.");
  git(dir, "checkout", "-q", "release/9.0");
  git(dir, "merge", "-q", "--no-ff", "-m", "Merge pull request from pr-follow-up", "pr-follow-up");
}

/** main with one commit, release/9.0 cut from it, then what `build` adds; both are the remote's branches afterwards. */
function releaseRepo(build: (dir: string) => void): { dir: string; judge: () => Promise<{ kind: string; missions?: string[]; message?: string; release?: string }> } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "og-release-range-"));
  git(dir, "init", "-q", "-b", "main");
  for (const [k, v] of [["user.email", PLANNER_EMAIL], ["user.name", "Fixture"], ["commit.gpgsign", "false"]] as const) git(dir, "config", k, v);
  writeManifest(dir, { app: { trust_threshold: "Tier-2", tmvc_roots: ["src/"], forbidden_zones: [] } });
  commit(dir, "init");
  git(dir, "checkout", "-q", "-b", "release/9.0");
  build(dir);
  for (const b of ["main", "release/9.0"]) git(dir, "update-ref", `refs/remotes/origin/${b}`, b);
  const judge = () =>
    withPlannerEnv(async () => {
      const manifest = await runTest(loadManifestEffect(dir), PlatformLive);
      return runTest(missionsForRange(dir, manifest, git(dir, "rev-parse", "main"), git(dir, "rev-parse", "HEAD")), PlatformLive);
    });
  return { dir, judge };
}

/** main moves on with its own mission and is merged into the release branch, as a sync does. */
function syncMain(dir: string): void {
  git(dir, "checkout", "-q", "main");
  write(dir, missionRel("MSN-0009"), "msn_id: MSN-0009\nskill_key: app\ngate_command: echo OK\ntrace_rows: []\n");
  commit(dir, "[MSN-0009] on main");
  git(dir, "checkout", "-q", "release/9.0");
  git(dir, "merge", "-q", "--no-ff", "-m", "Sync main", "main");
}

test("release range: every merge has one stamped, recorded mission; the newest is verified in full", async () => {
  const { dir, judge } = releaseRepo((d) => {
    pullRequest(d, "MSN-0001");
    syncMain(d);
    pullRequest(d, "MSN-0002");
    pullRequest(d, "MSN-0003");
  });
  const verdict = await judge();
  assert.equal(verdict.kind, "verify", JSON.stringify(verdict));
  assert.deepEqual(verdict.missions, [missionRel("MSN-0003")]);
  assert.match(verdict.release ?? "", /^origin\/release\/9\.0: 4 merges, /);
  const changed = await withPlannerEnv(() => runTest(discoverChangedMissions(dir, { baseRef: "main", headRef: "HEAD" }), PlatformLive));
  assert.ok(changed.kind === "ok");
  assert.deepEqual([changed.missions, changed.uniqueMsns], [[missionRel("MSN-0003")], ["MSN-0001", "MSN-0002", "MSN-0003"]]);
});

const BAD: [name: string, build: (dir: string) => void, problem: RegExp][] = [
  ["a commit without a pull request", (d) => (write(d, "src/direct.txt", "x\n"), void commit(d, "[MSN-0001] direct")), /is on the release branch without a pull request's merge/],
  ["a merge of two missions", (d) => pullRequest(d, "MSN-0002", { after: (r) => (write(r, "src/other.txt", "x\n"), void commit(r, "[MSN-0005] other")) }), /carries commits of .*\[MSN-0005\]/],
  ["a commit without a mission in a merge", (d) => pullRequest(d, "MSN-0002", { after: (r) => (write(r, "notes.txt", "x\n"), void commit(r, "notes")) }), /carries commits of no mission, \[MSN-0002\]/],
  ["no run record", (d) => pullRequest(d, "MSN-0002", { record: null }), /\[MSN-0002\] has no run record/],
  ["a failed run record", (d) => pullRequest(d, "MSN-0002", { record: (r) => ({ ...r, status: "FAIL" }) }), /\[MSN-0002\] has no passing run record/],
  ["a record whose check failed", (d) => pullRequest(d, "MSN-0002", { record: (r) => ({ ...r, checks: [{ name: "gate", exit: 1 }] }) }), /\[MSN-0002\] has no passing run record/],
  ["another mission's record", (d) => pullRequest(d, "MSN-0002", { record: (r) => ({ ...r, msn_id: "MSN-0001" }) }), /\[MSN-0002\] has no passing run record/],
  ["a record of a commit outside the merge", (d) => pullRequest(d, "MSN-0002", { record: (r) => ({ ...r, head: git(d, "rev-parse", "main") }) }), /names a commit outside its pull request/],
  ["a record of another tree", (d) => pullRequest(d, "MSN-0002", { record: (r) => ({ ...r, tree: git(d, "rev-parse", "main^{tree}") }) }), /names another tree than its commit/],
  ["code changed after the record", (d) => pullRequest(d, "MSN-0002", { after: (r) => (write(r, "src/late.txt", "x\n"), void commit(r, "[MSN-0002] late")) }), /\[MSN-0002\] changed after its run record: src\/late\.txt/],
  ["code changed after the record, in a file git would quote", (d) => pullRequest(d, "MSN-0002", { after: (r) => (write(r, "src/spät.txt", "x\n"), void commit(r, "[MSN-0002] late")) }), /\[MSN-0002\] changed after its run record: src\/spät\.txt/],
  ["a line break in a name stays escaped in the message", (d) => pullRequest(d, "MSN-0002", { after: (r) => (write(r, "src/a\n::error::b.txt", "x\n"), void commit(r, "[MSN-0002] late")) }), /changed after its run record: "src\/a\\n::error::b\.txt"/],
  ["a merge edited by hand", (d) => pullRequest(d, "MSN-0002", { edit: (r) => write(r, "src/evil.txt", "x\n") }), /\[MSN-0002\]: the merge was edited by hand/],
  ["a commit with an empty message", (d) => pullRequest(d, "MSN-0002", { after: (r) => (write(r, "notes.txt", "x\n"), git(r, "add", "-A"), void git(r, "commit", "-q", "--allow-empty-message", "-m", "")) }), /carries commits of \[MSN-0002\], no mission|carries commits of no mission, \[MSN-0002\]/],
  ["a record for another mission file", (d) => pullRequest(d, "MSN-0002", { record: (r) => ({ ...r, mission_path: ".gitagent/missions/MSN-0002.loose.yaml" }) }), /run record is for \.gitagent\/missions\/MSN-0002\.loose\.yaml/],
  ["two mission files of one id", (d) => pullRequest(d, "MSN-0002", { after: (r) => (write(r, ".gitagent/missions/MSN-0002.loose.yaml", "msn_id: MSN-0002\n"), void commit(r, "[MSN-0002] more")) }), /\[MSN-0002\] brings 2 mission files/],
  ["an old mission edited without a new stamp", (d) => followUp(d, OTHER_EMAIL), /MSN-0001\.work\.yaml has no Planner stamp among its own commits/],
  ["a mission file that names another mission", (d) => pullRequest(d, "MSN-0002", { declares: "MSN-0077" }), /MSN-0002\.work\.yaml names another mission/],
  ["a mission's merge committed with git's conflict in it", (d) => conflicted(d), /\[MSN-0002\]: the merge was edited by hand/],
  ["a mission no Planner stamped", (d) => pullRequest(d, "MSN-0002", { author: OTHER_EMAIL }), /MSN-0002\.work\.yaml has no Planner stamp/],
];
for (const [name, build, problem] of BAD) {
  test(`release range: ${name} fails the range`, async () => {
    const { judge } = releaseRepo((d) => {
      pullRequest(d, "MSN-0001");
      build(d);
      pullRequest(d, "MSN-0003");
    });
    const verdict = await judge();
    assert.equal(verdict.kind, "fail", JSON.stringify(verdict));
    assert.match(verdict.message ?? "", /mission contamination/);
    assert.match(verdict.message ?? "", problem);
  });
}

test("release range: only the tip of a remote release branch gets the rule; any other branch keeps one mission per range", async () => {
  const { dir, judge } = releaseRepo((d) => {
    pullRequest(d, "MSN-0001");
    pullRequest(d, "MSN-0002");
  });
  git(dir, "update-ref", "refs/remotes/origin/release/9.0", "HEAD~1");
  const behind = await judge();
  assert.equal(behind.kind, "fail");
  assert.doesNotMatch(behind.message ?? "", /may carry many missions/, "a local release branch is not the remote's");
  git(dir, "update-ref", "-d", "refs/remotes/origin/release/9.0");
  git(dir, "update-ref", "refs/remotes/origin/feature", "HEAD");
  assert.equal((await judge()).kind, "fail");
});

// The second name is one git quotes unless it is asked with -z (MSN-0525).
for (const name of ["renamed", "prüfung"]) {
  test(`release range: a mission the Planner renamed later (${name}) keeps the older merge valid (MSN-0504)`, async () => {
    const { judge } = releaseRepo((d) => {
      pullRequest(d, "MSN-0001");
      pullRequest(d, "MSN-0002");
      followUp(d, PLANNER_EMAIL, name);
    });
    const verdict = await judge();
    assert.equal(verdict.kind, "verify", JSON.stringify(verdict));
    assert.deepEqual(verdict.missions, [`.gitagent/missions/MSN-0001.${name}.yaml`]);
  });
}

test("release range: the same answer after the release was merged, and from another checkout (MSN-0504)", async () => {
  const { dir, judge } = releaseRepo((d) => {
    pullRequest(d, "MSN-0001");
    git(d, "checkout", "-q", "main");
    write(d, "docs.txt", "main\n");
    commit(d, "docs on main");
    syncMain(d);
    pullRequest(d, "MSN-0002");
  });
  // The base of the event may be older than the sync, whose commits need no mission.
  const [older, base, tip] = [git(dir, "rev-parse", "main~2"), git(dir, "rev-parse", "main"), git(dir, "rev-parse", "HEAD")];
  assert.equal((await judge()).kind, "verify");
  git(dir, "checkout", "-q", "main");
  const changed = await withPlannerEnv(() => runTest(discoverChangedMissions(dir, { baseRef: "main", headRef: "release/9.0" }), PlatformLive));
  assert.equal(changed.kind, "ok", "judged from main's checkout");
  git(dir, "merge", "-q", "--no-ff", "-m", "Release 9.0", "release/9.0");
  git(dir, "update-ref", "refs/remotes/origin/main", "main");
  for (const from of [base, older]) {
    const rerun = await withPlannerEnv(async () => runTest(missionsForRange(dir, await runTest(loadManifestEffect(dir), PlatformLive), from, tip), PlatformLive));
    assert.equal(rerun.kind, "verify", JSON.stringify(rerun));
  }
});

test("release range: a sync somebody edited by hand passes and is named with its files (MSN-0504)", async () => {
  const sync = (d: string, edit: boolean): void => {
    git(d, "checkout", "-q", "main");
    write(d, "docs.txt", "main\n");
    commit(d, "docs on main");
    git(d, "checkout", "-q", "-b", "sync", "release/9.0");
    git(d, "merge", "-q", "--no-ff", "--no-commit", "main");
    if (edit) write(d, "src/evil.txt", "x\n");
    commit(d, "Merge main");
    git(d, "checkout", "-q", "release/9.0");
    git(d, "merge", "-q", "--no-ff", "-m", "Merge pull request from sync", "sync");
  };
  const release = async (edit: boolean): Promise<string> => {
    const verdict = await releaseRepo((d) => {
      pullRequest(d, "MSN-0001");
      sync(d, edit);
      pullRequest(d, "MSN-0002");
    }).judge();
    assert.equal(verdict.kind, "verify", JSON.stringify(verdict));
    return verdict.release ?? "";
  };
  assert.match(await release(true), /3 merges, 2 with one stamped mission .*, 1 without a mission;[^]*not merged by git alone[^]*differs from git's automatic merge in: src\/evil\.txt/);
  assert.doesNotMatch(await release(false), /not merged by git alone/);
});

test("a range with several merge bases fails: its change could undo work on main and still look empty (MSN-0504)", async () => {
  const { dir, judge } = releaseRepo(() => undefined);
  git(dir, "checkout", "-q", "-b", "pr", "main");
  write(dir, "src/a.txt", "old\n");
  const work = commit(dir, "[MSN-0001] work");
  git(dir, "checkout", "-q", "main");
  write(dir, "src/b.txt", "fix\n");
  const fix = commit(dir, "[MSN-0002] fix");
  git(dir, "merge", "-q", "--no-ff", "-m", "Merge work", work);
  git(dir, "checkout", "-q", "pr");
  git(dir, "merge", "-q", "--no-ff", "--no-commit", fix);
  git(dir, "rm", "-q", "-f", "src/b.txt");
  commit(dir, "Merge main, without its fix");
  const verdict = await judge();
  assert.equal(verdict.kind, "fail");
  assert.match(verdict.message ?? "", /2 merge bases.*merge the base branch into this branch first/);
});

test("release range: a hand-edited merge inside a mission's pull request is named; it can undo a fix of main (MSN-0510)", async () => {
  const release = async (undo: boolean): Promise<string> => {
    const { judge } = releaseRepo((d) => {
      pullRequest(d, "MSN-0001");
      git(d, "checkout", "-q", "main");
      write(d, "docs.txt", "fixed on main\n");
      commit(d, "docs on main");
      git(d, "checkout", "-q", "-b", "with-main", "release/9.0");
      git(d, "merge", "-q", "--no-ff", ...(undo ? ["-s", "ours"] : []), "-m", "Merge main", "main");
      write(d, missionRel("MSN-0002"), "msn_id: MSN-0002\nskill_key: app\ngate_command: echo OK\ngate_success_substring: OK\ntrace_rows: []\n");
      const head = commit(d, "[MSN-0002] work");
      write(d, ".gitagent/runs/MSN-0002.json", JSON.stringify({ schema: "opengantry.run-record.v1", kind: "verify", msn_id: "MSN-0002", mission_path: missionRel("MSN-0002"), head, tree: git(d, "rev-parse", `${head}^{tree}`), checks: [{ name: "gate", exit: 0 }], status: "PASS" }));
      commit(d, "[MSN-0002] Run record.");
      git(d, "checkout", "-q", "release/9.0");
      git(d, "merge", "-q", "--no-ff", "-m", "Merge pull request from with-main", "with-main");
    });
    const verdict = await judge();
    assert.equal(verdict.kind, "verify", JSON.stringify(verdict));
    return verdict.release ?? "";
  };
  assert.match(await release(true), /not merged by git alone[^]*differs from git's automatic merge in: docs\.txt/);
  assert.doesNotMatch(await release(false), /not merged by git alone/);
});

test("release range: the base merged into the pull request after its record, and a subject with a leading space (MSN-0517)", async () => {
  const update = (then?: (r: string) => void) => (d: string): void => {
    git(d, "branch", "early");
    pullRequest(d, "MSN-0002");
    const now = git(d, "rev-parse", "release/9.0");
    git(d, "checkout", "-q", "-B", "release/9.0", "early");
    pullRequest(d, "MSN-0003", { after: (r) => (git(r, "merge", "-q", "--no-edit", now), then?.(r)) });
    // The release branch as the host has it: MSN-0002's merge first, then MSN-0003's.
    const merge = git(d, "commit-tree", `${git(d, "rev-parse", "pr-MSN-0003")}^{tree}`, "-p", now, "-p", "pr-MSN-0003", "-m", "Merge pull request from pr-MSN-0003");
    git(d, "reset", "-q", "--hard", merge);
  };
  const synced = await releaseRepo(update()).judge();
  assert.equal(synced.kind, "verify", JSON.stringify(synced));
  const edited = await releaseRepo(update((r) => (write(r, "src/late.txt", "x\n"), void commit(r, "[MSN-0003] late")))).judge();
  assert.equal(edited.kind, "fail");
  assert.match(edited.message ?? "", /\[MSN-0003\] changed after its run record: src\/late\.txt/);
  // Both sides changed one file: git merges it cleanly, or a merge by hand drops the mission's part of it.
  const shared = (byHand: boolean) => (d: string): void => {
    const body = (top: string, end: string) => [top, ..."abcdefgh", end, ""].join("\n");
    git(d, "checkout", "-q", "main");
    write(d, "src/shared.txt", body("1", "1"));
    commit(d, "[MSN-0009] shared");
    git(d, "checkout", "-q", "release/9.0");
    git(d, "merge", "-q", "--no-ff", "-m", "Sync main", "main");
    const early = git(d, "rev-parse", "HEAD");
    const work = (msn: string, text: string, from: string, after?: () => void): string => {
      git(d, "checkout", "-q", "-B", `pr-${msn}`, from);
      write(d, missionRel(msn), `msn_id: ${msn}\nskill_key: app\ngate_command: echo OK\ngate_success_substring: OK\ntrace_rows: []\n`);
      write(d, "src/shared.txt", text);
      const head = commit(d, `[${msn}] work`);
      write(d, `.gitagent/runs/${msn}.json`, JSON.stringify({ schema: "opengantry.run-record.v1", kind: "verify", msn_id: msn, mission_path: missionRel(msn), head, tree: git(d, "rev-parse", `${head}^{tree}`), checks: [{ name: "gate", exit: 0 }], status: "PASS" }));
      commit(d, `[${msn}] Run record.`);
      after?.();
      return git(d, "rev-parse", "HEAD");
    };
    const land = (msn: string, onto: string): string => (git(d, "checkout", "-q", "-B", "release/9.0", onto), git(d, "merge", "-q", "--no-ff", "-m", `Merge ${msn}`, `pr-${msn}`), git(d, "rev-parse", "HEAD"));
    work("MSN-0002", body("2", "1"), early);
    const now = land("MSN-0002", early);
    work("MSN-0003", body("1", "3"), early, () => {
      git(d, "merge", "-q", "--no-commit", now);
      if (byHand) git(d, "checkout", "-q", now, "--", "src/shared.txt");
      git(d, "commit", "-q", "-m", "Merge release/9.0");
    });
    land("MSN-0003", now);
  };
  const clean = await releaseRepo(shared(false)).judge();
  assert.equal(clean.kind, "verify", JSON.stringify(clean));
  const dropped = await releaseRepo(shared(true)).judge();
  assert.match(dropped.message ?? "", /\[MSN-0003\]: merge [0-9a-f]{12} after its run record was edited by hand/);
  const spaced = await releaseRepo((d) => (pullRequest(d, "MSN-0001"), pullRequest(d, "MSN-0002", { after: (r) => (write(r, "src/b.txt", "x\n"), git(r, "add", "-A"), void git(r, "commit", "-q", "--cleanup=verbatim", "-m", " [MSN-0002] spaced")) }))).judge();
  assert.doesNotMatch(spaced.message ?? "", /no mission/);
  assert.match(spaced.message ?? "", /changed after its run record: src\/b\.txt/);
});
