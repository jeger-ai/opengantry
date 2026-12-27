import { runTest } from "#core/testing/run-test.js";
import { PlatformLive } from "#git/platform.js";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execSync, spawnSync } from "node:child_process";
import { ZERO_SHA, parsePrePushRefLines, pushRangesFromRefLines } from "#missions/git/git-hooks.js";
import { getRepoRoot } from "./test-git.js";
import { copyMissionSchema } from "./test-fixtures.js";

const CLI = path.join(getRepoRoot(), "dist", "cli", "index.js");

function tempRepo(branch = "feature/x"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "og-hook-"));
  const run = (cmd: string) => execSync(cmd, { cwd: dir, stdio: "pipe" });
  run("git init -q -b main");
  run('git config user.email "t@example.test" && git config user.name t && git config commit.gpgsign false');
  fs.writeFileSync(path.join(dir, "a.txt"), "a\n");
  run("git add a.txt && git commit -q -m one");
  fs.writeFileSync(path.join(dir, "a.txt"), "b\n");
  run("git commit -q -am two");
  if (branch !== "main") {
    run(`git checkout -q -b ${branch}`);
    fs.writeFileSync(path.join(dir, "b.txt"), "b\n");
    run("git add b.txt && git commit -q -m three");
  }
  return dir;
}

function sha(dir: string, ref: string): string {
  return execSync(`git rev-parse ${ref}`, { cwd: dir, encoding: "utf8" }).trim();
}

function cli(dir: string, args: string[], input = ""): { status: number | null; out: string } {
  const r = spawnSync(process.execPath, [CLI, ...args], { cwd: dir, encoding: "utf8", input, env: { ...process.env, NO_COLOR: "1" } });
  return { status: r.status, out: `${r.stdout}${r.stderr}` };
}

test("parsePrePushRefLines keeps well-formed ref lines and drops the rest", () => {
  const a = "a".repeat(40);
  const lines = parsePrePushRefLines(`refs/heads/x ${a} refs/heads/x ${ZERO_SHA}\n\nnot a line\nrefs/heads/y ${a} refs/heads/y ${a} extra\n`);
  assert.deepEqual(lines, [{ localRef: "refs/heads/x", localSha: a, remoteRef: "refs/heads/x", remoteSha: ZERO_SHA }]);
});

test("pushRangesFromRefLines: deletion contributes nothing, update is remote..local, new ref falls back to the parent", async () => {
  const dir = tempRepo();
  const head = sha(dir, "HEAD");
  const parent = sha(dir, "HEAD~1");
  const del = { localRef: "(delete)", localSha: ZERO_SHA, remoteRef: "refs/heads/old", remoteSha: head };
  const upd = { localRef: "refs/heads/x", localSha: head, remoteRef: "refs/heads/x", remoteSha: parent };
  assert.deepEqual(await runTest(pushRangesFromRefLines(dir, [del]), PlatformLive), []);
  assert.deepEqual(await runTest(pushRangesFromRefLines(dir, [upd]), PlatformLive), [{ base: parent, head }]);
  const fresh = { localRef: "refs/heads/x", localSha: head, remoteRef: "refs/heads/x", remoteSha: ZERO_SHA };
  assert.deepEqual(await runTest(pushRangesFromRefLines(dir, [fresh]), PlatformLive), [{ base: sha(dir, "main"), head }]);
});

test("pushRangesFromRefLines: a new ref from the remote's main starts at that merge-base when local main lags", async () => {
  const dir = tempRepo("main");
  const run = (cmd: string) => execSync(cmd, { cwd: dir, stdio: "pipe" });
  fs.writeFileSync(path.join(dir, "merged.txt"), "already merged\n");
  run("git add merged.txt && git commit -q -m merged");
  const remoteMain = sha(dir, "HEAD");
  run(`git update-ref refs/remotes/upstream/main ${remoteMain}`);
  run("git reset -q --hard HEAD~1");
  run("git checkout -q -b feature/y refs/remotes/upstream/main");
  fs.writeFileSync(path.join(dir, "c.txt"), "c\n");
  run("git add c.txt && git commit -q -m four");
  const head = sha(dir, "HEAD");
  const fresh = { localRef: "refs/heads/feature/y", localSha: head, remoteRef: "refs/heads/feature/y", remoteSha: ZERO_SHA };
  assert.deepEqual(await runTest(pushRangesFromRefLines(dir, [fresh], "upstream"), PlatformLive), [{ base: remoteMain, head }]);
  // A remote-tracking ref older than local main loses to it: the newest merge-base wins.
  run(`git update-ref refs/remotes/upstream/main ${sha(dir, "main~1")}`);
  assert.deepEqual(await runTest(pushRangesFromRefLines(dir, [fresh], "upstream"), PlatformLive), [{ base: sha(dir, "main"), head }]);
});

test("pushRangesFromRefLines: an update after merging the remote's main starts at that main, not the old remote sha", async () => {
  const dir = tempRepo();
  const run = (cmd: string) => execSync(cmd, { cwd: dir, stdio: "pipe" });
  const pushed = sha(dir, "HEAD");
  run("git checkout -q main");
  fs.writeFileSync(path.join(dir, "merged.txt"), "merged on main\n");
  run("git add merged.txt && git commit -q -m merged");
  run(`git update-ref refs/remotes/origin/main ${sha(dir, "HEAD")}`);
  run("git checkout -q feature/x && git merge -q --no-edit refs/remotes/origin/main");
  const head = sha(dir, "HEAD");
  const upd = { localRef: "refs/heads/feature/x", localSha: head, remoteRef: "refs/heads/feature/x", remoteSha: pushed };
  assert.deepEqual(await runTest(pushRangesFromRefLines(dir, [upd], "origin"), PlatformLive), [{ base: sha(dir, "refs/remotes/origin/main"), head }]);
});

test("gantry hook pre-push: a ref deletion exits 0 without verifying; a range without missions passes", () => {
  const dir = tempRepo();
  const head = sha(dir, "HEAD");
  const deletion = cli(dir, ["hook", "pre-push", "origin", "git@example.test:o/r.git"], `(delete) ${ZERO_SHA} refs/heads/old ${head}\n`);
  assert.equal(deletion.status, 0);
  assert.match(deletion.out, /nothing to verify/);
  const update = cli(dir, ["hook", "pre-push", "origin", "git@example.test:o/r.git"], `refs/heads/x ${head} refs/heads/x ${sha(dir, "HEAD~1")}\n`);
  assert.equal(update.status, 0, update.out);
});

test("gantry hook pre-push says that a commit which is not checked out is not checked here, and lets it pass (MSN-0523)", () => {
  const dir = tempRepo();
  const git = (cmd: string): string => execSync(`git ${cmd}`, { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  const base = sha(dir, "HEAD");
  // The mission of the pushed branch would fail, and the manifest it changes is not the checkout's.
  git("switch -qc other");
  fs.mkdirSync(path.join(dir, ".gitagent/missions"), { recursive: true });
  fs.writeFileSync(path.join(dir, ".gitagent/missions/MSN-0001.x.yaml"), "msn_id: MSN-0001\n");
  git("add -A");
  git("commit -qm x");
  const other = sha(dir, "HEAD");
  git("-c tag.gpgSign=false tag -a v1 -m v1");
  const push = (local: string) => cli(dir, ["hook", "pre-push", "origin", "x"], `refs/heads/other ${local} refs/heads/other ${base}\n`);
  assert.notEqual(push(other).status, 0, "control: checked out, the mission is judged and fails");
  assert.notEqual(push(git("rev-parse v1")).status, 0, "a tag on the checked-out commit is that commit");
  git(`switch -q --detach ${base}`);
  const r = push(other);
  assert.equal(r.status, 0, r.out);
  assert.ok(r.out.includes(`${other.slice(0, 12)} is not checked out, so nothing is checked here; the checks of its pull request do that`), r.out);
  assert.doesNotMatch(r.out, /gantry verify/);
});

test("gantry hook pre-push judges a changed mission whatever its file is called (MSN-0525)", () => {
  for (const name of ["plain", "prüfung", 'a"b', "a\tb", "a\nb"]) {
    const dir = tempRepo();
    const rel = `.gitagent/missions/MSN-0001.${name}.yaml`;
    fs.mkdirSync(path.join(dir, ".gitagent/missions"), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), "msn_id: MSN-0001\n");
    const base = sha(dir, "HEAD");
    // A tracking branch, so that the hook also asks which commits are unpushed.
    execSync(`git update-ref refs/remotes/origin/main ${base} && git add -A && git commit -qm x`, { cwd: dir, stdio: "pipe" });
    const r = cli(dir, ["hook", "pre-push", "origin", "x"], `refs/heads/x ${sha(dir, "HEAD")} refs/heads/x ${base}\n`);
    assert.ok(r.out.includes(`gantry verify --mission ${rel}`), `${name}: ${r.out}`);
    assert.notEqual(r.status, 0, name);
  }
});

test("gantry hook pre-commit without a pinned mission is a no-op that exits 0", () => {
  const dir = tempRepo();
  const r = cli(dir, ["hook", "pre-commit"]);
  assert.equal(r.status, 0, r.out);
  assert.match(r.out, /no pinned mission/);
});

test("gantry hook post-checkout creates EXECUTOR_LOG.md only for a mission with trace rows, on a feature branch (MSN-0522)", () => {
  const created = (mission: string | null, { branch, flag = "1", name = "m.yaml" }: { branch?: string; flag?: string; name?: string } = {}): boolean => {
    const repo = tempRepo(branch);
    if (mission !== null) {
      fs.mkdirSync(path.join(repo, ".gitagent/missions"), { recursive: true });
      fs.writeFileSync(path.join(repo, ".gitagent/missions", name), mission);
      copyMissionSchema(path.join(getRepoRoot(), ".gitagent/planner"), path.join(repo, ".gitagent/planner"));
    }
    const r = cli(repo, ["hook", "post-checkout", "0".repeat(40), sha(repo, "HEAD"), flag]);
    assert.equal(r.status, 0, r.out);
    return fs.existsSync(path.join(repo, "EXECUTOR_LOG.md"));
  };
  const yaml = (rows: string): string => `msn_id: MSN-0001\nskill_key: ui\ngate_command: echo OK\ntrace_rows:${rows}\n`;
  const row = '\n  - dod_id: "1"\n    trace_quote: q\n    anchor: "1"\n    status: PASS';
  // No mission, one proven by a run record, or one that does not parse: `git add -A` finds nothing of gantry's.
  for (const mission of [null, yaml(" []"), "trace_rows: [\n"]) assert.equal(created(mission), false, String(mission));
  // Every form the mission parser reads.
  for (const rows of [row, ` # from 4.x${row}`, ' [{ dod_id: "1", trace_quote: q, anchor: "1", status: PASS }]']) assert.equal(created(yaml(rows)), true, rows);
  assert.equal(created("# [MSN-0001]\n\n| DoD # | Quote | Anchor | Status |\n|---|---|---|---|\n| 1 | q | 1 | PASS |\n", { name: "m.md" }), true);
  assert.deepEqual([created(yaml(row), { branch: "main" }), created(yaml(row), { flag: "0" })], [false, false]);
});
