import { runTest } from "#core/testing/run-test.js";
import { gitChildEnv } from "#git/git-env.js";
import { VerifyLive } from "#verify/live.js";
import { runVerifyContract, type VerifyContractResult } from "#verify/run.js";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

const CONTRACT = ["schema: opengantry.verify.v1", "scope: { allowed_paths: [mine], forbidden_paths: [mine/closed] }", 'rules: [{ name: no secret, files: ["**"], forbid: secret }]', 'tests: { files: ["**/*.test.js"] }', 'imports: [{ name: no fs, files: ["mine/**"], forbid: ["node:fs"] }]', "checks: []", ""].join("\n");

/** A branch `work` that changed mine/a.txt, and a `main` that has moved on since. */
function repo() {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "og-verify-worktree-")));
  const git = (...args: string[]): string => {
    const r = spawnSync("git", ["-C", dir, "-c", "user.email=f@example.com", "-c", "user.name=F", "-c", "commit.gpgsign=false", ...args], { encoding: "utf8", env: gitChildEnv() });
    assert.equal(r.status, 0, `git ${args.join(" ")}: ${r.stderr}`);
    return r.stdout.trim();
  };
  const write = (rel: string, body: string): void => (fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true }), fs.writeFileSync(path.join(dir, rel), body));
  const commit = (message: string): void => (git("add", "-A"), void git("commit", "-qm", message));
  git("init", "-q", "-b", "main");
  for (const [rel, body] of [["verify.yaml", CONTRACT], ["mine/a.txt", "a\n"], ["theirs/b.txt", "b\n"], ["theirs/b.test.js", 'test("b", () => { expect(b()).toBe(1); });\n']] as const) write(rel, body);
  commit("base");
  git("checkout", "-qb", "work");
  write("mine/a.txt", "a\nmore\n");
  commit("mine");
  git("checkout", "-q", "main");
  write("theirs/b.txt", "secret\n");
  write("theirs/new.txt", "n\n");
  commit("theirs");
  git("checkout", "-q", "work");
  const verify = (mode?: "worktree"): Promise<VerifyContractResult> => runTest(runVerifyContract({ cwd: dir, base: "main", ...(mode ? { mode } : {}) }), VerifyLive);
  return { dir, git, write, commit, verify };
}
const POSIX_ONLY = { skip: process.platform === "win32" };

test("verify --worktree: what main changed since is not yours; on a clean tree it judges what the committed run judges (MSN-0533)", async () => {
  const r = repo();
  const [committed, worktree] = [await r.verify(), await r.verify("worktree")];
  assert.deepEqual([worktree.status, worktree.paths.changed, worktree.size.added, worktree.rules], ["pass", ["mine/a.txt"], 1, committed.rules], worktree.problems.join(" | "));
  assert.deepEqual([committed.paths, committed.size, committed.tests], [worktree.paths, worktree.size, worktree.tests]);
  assert.equal(worktree.base, r.git("rev-parse", "main"), "the result still names the base, and the rules come from it");

  r.write("mine/new.txt", "one\ntwo\n");
  r.write("theirs/b.txt", "mine now\n");
  const more = await r.verify("worktree");
  assert.deepEqual([more.paths.changed, more.paths.outside, more.size.added], [["mine/a.txt", "mine/new.txt", "theirs/b.txt"], ["theirs/b.txt"], 4]);
});

test("verify --worktree: the rules are those of the base as it is now, and several merge bases are refused (MSN-0533)", async () => {
  const r = repo();
  r.git("checkout", "-q", "main");
  r.write("verify.yaml", CONTRACT.replace("forbid: secret", "forbid: more"));
  r.commit("a stricter rule");
  r.git("checkout", "-q", "work");
  assert.match((await r.verify("worktree")).problems.join(), /rule "no secret": mine\/a\.txt:2/);

  const start = r.git("rev-parse", "main");
  const mine = r.git("rev-parse", "work");
  r.git("merge", "-q", "--no-edit", start);
  r.git("checkout", "-q", "main");
  r.git("merge", "-q", "--no-edit", mine);
  r.git("checkout", "-q", "work");
  await assert.rejects(r.verify("worktree"), /merge bases/);
});

test("verify --worktree: a nested repository is one path without lines, a link is the line git stores (MSN-0533)", POSIX_ONLY, async () => {
  const r = repo();
  const outside = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "og-outside-")), "notes.txt");
  fs.writeFileSync(outside, "secret\nsecret\nsecret\n");
  assert.equal(spawnSync("git", ["init", "-q", path.join(r.dir, "mine/nested")], { env: gitChildEnv() }).status, 0);
  r.write("mine/nested/x.txt", "secret\n");
  fs.symlinkSync("../theirs", path.join(r.dir, "mine/folder"));
  fs.symlinkSync("../theirs", path.join(r.dir, "mine/folder.test.js"));
  fs.symlinkSync(outside, path.join(r.dir, "mine/notes.txt"));
  const v = await r.verify("worktree");
  assert.deepEqual([v.status, v.paths.changed, v.size.added], ["pass", ["mine/a.txt", "mine/folder", "mine/folder.test.js", "mine/nested/", "mine/notes.txt"], 4], v.problems.join(" | "));
  r.git("add", "mine/folder", "mine/folder.test.js", "mine/notes.txt");
  assert.deepEqual((await r.verify("worktree")).size.added, 4, "staged, the links count the same");

  // Its path is judged like any other.
  fs.renameSync(path.join(r.dir, "mine/nested"), path.join(r.dir, "mine/closed"));
  assert.deepEqual((await r.verify("worktree")).paths.forbidden, ["mine/closed/"]);
  fs.renameSync(path.join(r.dir, "mine/closed"), path.join(r.dir, "elsewhere"));
  assert.deepEqual((await r.verify("worktree")).paths.outside, ["elsewhere/"]);
  const cli = spawnSync(process.execPath, [path.resolve("dist/cli/index.js"), "verify", "--contract", "--base", "main", "--worktree"], { cwd: r.dir, encoding: "utf8", env: gitChildEnv() });
  assert.match(cli.stdout + cli.stderr, /verify: note: elsewhere\/ is a repository of its own, only its path was judged/);
});

test("verify --worktree: a classifier gets the diff of your work, not of main's (MSN-0533)", POSIX_ONLY, async () => {
  const r = repo();
  const got = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "og-classifier-")), "input.json");
  r.git("checkout", "-q", "main");
  r.write("verify.yaml", `${CONTRACT}criticality:\n  classifier: { run: "cat > '${got}'; echo '{\\"level\\":\\"high\\"}'" }\n`);
  r.commit("ask");
  r.git("checkout", "-q", "work");
  assert.equal((await r.verify("worktree")).criticality.level, "high");
  const input = JSON.parse(fs.readFileSync(got, "utf8")) as { diff: string; changed: string[] };
  assert.deepEqual([input.changed, /more/.test(input.diff), /theirs/.test(input.diff)], [["mine/a.txt"], true, false]);
});
