// MSN-0541: the base commit decides whether the contract is read from git or from the disk, not what the change wrote.
import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { runTest } from "#core/testing/run-test.js";
import { gitChildEnv } from "#git/git-env.js";
import { PlatformLive } from "#git/platform.js";
import { runCageCheckEffect } from "#cage/cage-check.js";
import { VerifyLive } from "#verify/live.js";
import { checkVerifyResult, runVerifyContract, type VerifyContractOptions } from "#verify/run.js";

const git = (cwd: string, ...args: string[]): string => {
  const r = spawnSync("git", ["-c", "user.name=x", "-c", "user.email=x@example.org", "-c", "commit.gpgsign=false", ...args], { cwd, env: gitChildEnv(), encoding: "utf8" });
  assert.equal(r.status, 0, `git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
};
const write = (dest: string, rel: string, text: string): void => {
  fs.mkdirSync(path.dirname(path.join(dest, rel)), { recursive: true });
  fs.writeFileSync(path.join(dest, rel), text);
};
const STRICT = "schema: opengantry.verify.v1\nscope: { allowed_paths: [src] }\n";
const LOOSE = "schema: opengantry.verify.v1\n";
/** `main` holds the contracts named in `committed`; the branch `work` changes a file outside their scope. */
function repo(...committed: string[]): string {
  const dest = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "og-contract-source-")));
  git(dest, "init", "-q", "-b", "main");
  for (const rel of committed) write(dest, rel, STRICT);
  write(dest, "other.txt", "old\n");
  git(dest, "add", "-A");
  git(dest, "commit", "-qm", "base");
  git(dest, "checkout", "-q", "-b", "work");
  write(dest, "other.txt", "new\n");
  return dest;
}
const commit = (dest: string): void => {
  git(dest, "add", "-A");
  git(dest, "commit", "-qm", "work");
  assert.equal(git(dest, "status", "--porcelain"), "", "a clean tree");
};
async function judge(cwd: string, opts: VerifyContractOptions = { base: "main" }): Promise<[status: string, source: string, outside: boolean]> {
  const r = await runTest(runVerifyContract({ cwd, ...opts }), VerifyLive);
  return [r.status, r.contract.source, r.paths.outside.includes("other.txt")];
}
const HELD = ["fail", "base", true];
const code = (gxtCode: string) => ({ gxtCode, exitCode: 2 });

test("a contract that the base has decides, however the change takes it out of git", async () => {
  for (const rel of ["verify.yaml", "ci/gate.yaml"]) {
    const loose = (dest: string): void => write(dest, rel, LOOSE);
    const contract = (dest: string): string => path.join(dest, rel);
    const edited = repo(rel);
    loose(edited);
    assert.deepEqual(await judge(edited, { base: "main", mode: "worktree", contract: contract(edited) }), HELD, `${rel}: only edited`);
    git(edited, "rm", "-q", "--cached", rel);
    assert.deepEqual(await judge(edited, { base: "main", mode: "worktree", contract: contract(edited) }), HELD, `${rel}: out of the index`);
    write(edited, ".gitignore", `${rel}\n`);
    commit(edited);
    assert.deepEqual(await judge(edited, { base: "main", contract: contract(edited) }), HELD, `${rel}: removal committed, copy ignored`);
    const moved = repo(rel);
    git(moved, "mv", rel, "old.yaml");
    loose(moved);
    assert.deepEqual(await judge(moved, { base: "main", mode: "worktree", contract: contract(moved) }), HELD, `${rel}: moved, a new one in its place`);
    const folder = repo(rel);
    git(folder, "rm", "-q", rel);
    write(folder, `${rel}/readme`, "a folder of that name\n");
    commit(folder);
    fs.rmSync(path.join(folder, rel), { recursive: true });
    loose(folder);
    assert.deepEqual(await judge(folder, { base: "main", mode: "worktree", contract: contract(folder) }), HELD, `${rel}: a folder of its name in HEAD`);
  }
});

test("a copy of a contract the branch once had cannot choose its base", async () => {
  const dest = repo("verify.yaml");
  git(dest, "rm", "-q", "--cached", "verify.yaml");
  write(dest, "verify.yaml", `${LOOSE}base: work~1\n`);
  write(dest, ".gitignore", "verify.yaml\nresult.json\n");
  commit(dest);
  await assert.rejects(runTest(runVerifyContract({ cwd: dest }), VerifyLive), code("GXT_VERIFY_BASE_REQUIRED"));
});

test("a stored pass under a copy on the disk is not accepted", async () => {
  const dest = repo("verify.yaml");
  git(dest, "rm", "-q", "--cached", "verify.yaml");
  write(dest, "verify.yaml", LOOSE);
  write(dest, ".gitignore", "verify.yaml\nresult.json\n");
  commit(dest);
  // What a version before this one wrote and accepted: a pass, with the sha256 of the copy.
  const r = await runTest(runVerifyContract({ cwd: dest, base: "main" }), VerifyLive);
  const sha256 = crypto.createHash("sha256").update(LOOSE).digest("hex");
  write(dest, "result.json", JSON.stringify({ ...r, status: "pass", problems: [], contract: { ...r.contract, source: "disk", sha256 } }));
  assert.match((await runTest(checkVerifyResult(path.join(dest, "result.json"), { cwd: dest, base: "main" }), VerifyLive)).problems.join(), /the contract changed after the result was written/);
});

test("what stays: a contract git never knew, one from outside, and one that is new on the branch", async () => {
  const never = repo();
  write(never, "verify.yaml", `${STRICT}base: main\n`);
  assert.deepEqual(await judge(never, { mode: "worktree" }), ["fail", "disk", true], "it may name its base");
  const outside = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "og-contract-outside-")), "verify.yaml");
  fs.writeFileSync(outside, `${LOOSE}base: main\n`);
  const known = repo();
  commit(known);
  assert.deepEqual(await judge(known, { contract: outside }), ["pass", "disk", false]);
  const added = repo();
  write(added, "verify.yaml", LOOSE);
  commit(added);
  await assert.rejects(judge(added), code("GXT_VERIFY_CONTRACT_NOT_AT_BASE"));
  git(added, "rm", "-q", "--cached", "verify.yaml");
  await assert.rejects(judge(added, { base: "main", mode: "worktree" }), code("GXT_VERIFY_CONTRACT_NOT_AT_BASE"), "out of the index, still in HEAD");
  // Taken out on main for good: the copy on the disk counts again once the base no longer has the file.
  const retired = repo("verify.yaml");
  git(retired, "checkout", "-q", "-f", "main");
  git(retired, "rm", "-q", "verify.yaml");
  git(retired, "commit", "-qm", "no contract any more");
  write(retired, "verify.yaml", STRICT);
  write(retired, "other.txt", "new\n");
  assert.deepEqual(await judge(retired, { base: "main", mode: "worktree" }), ["fail", "disk", true]);
});

test("a replaced or grafted base commit is not believed, by verify or by cage check", async () => {
  const cage = async (cwd: string): Promise<string[]> => (await runTest(runCageCheckEffect({ cwd, base: "main" }), PlatformLive)).changes.map((c) => c.path);
  for (const trick of ["replace", "graft"]) {
    const dest = repo("verify.yaml", ".github/workflows/ci.yml");
    write(dest, ".github/workflows/ci.yml", "changed\n");
    commit(dest);
    const [main, first] = [git(dest, "rev-parse", "main"), git(dest, "rev-parse", "work")];
    write(dest, "src/a.ts", "new\n");
    commit(dest);
    if (trick === "replace") git(dest, "replace", main, git(dest, "commit-tree", "work^{tree}", "-m", "looks like the work"));
    else write(dest, ".git/info/grafts", `${first}\n${main} ${first}\n`);
    assert.deepEqual([await judge(dest), await cage(dest)], [HELD, [".github/workflows/ci.yml"]], trick);
  }
});

test("names and texts: a colon in front, a folder that once had the name, no commit yet, no base named", async () => {
  const colon = repo(":team.yaml");
  assert.deepEqual(await judge(colon, { base: "main", mode: "worktree", contract: path.join(colon, ":team.yaml") }), HELD);
  const folder = repo("handover/example.yaml");
  git(folder, "mv", "handover", "archive");
  commit(folder);
  git(folder, "branch", "-f", "main", "work");
  write(folder, "handover", `${STRICT}base: main\n`);
  assert.equal((await judge(folder, { mode: "worktree", contract: path.join(folder, "handover") }))[1], "disk", "no commit ever had a file of that name");
  const unborn = repo();
  git(unborn, "checkout", "-q", "--orphan", "empty");
  write(unborn, "verify.yaml", LOOSE);
  await assert.rejects(judge(unborn), code("GXT_VERIFY_NO_HEAD"));
  const retired = repo("verify.yaml");
  git(retired, "rm", "-q", "--cached", "verify.yaml");
  git(retired, "commit", "-qm", "no contract any more");
  await assert.rejects(judge(retired, { mode: "worktree" }), code("GXT_VERIFY_BASE_REQUIRED"), "not: name a base in the contract");
});

test("git cannot say what the base holds: refused, not taken for a contract that is not there", async () => {
  const dest = repo("verify.yaml");
  const tree = git(dest, "rev-parse", "main^{tree}");
  git(dest, "rm", "-q", "--cached", "verify.yaml");
  write(dest, "verify.yaml", LOOSE);
  write(dest, ".gitignore", "verify.yaml\n");
  commit(dest);
  fs.rmSync(path.join(dest, ".git/objects", tree.slice(0, 2), tree.slice(2)));
  await assert.rejects(judge(dest), code("GXT_VERIFY_GIT_FAILED"));
});
