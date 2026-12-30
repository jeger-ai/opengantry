// MSN-0540 (issue #409): `scope.allow_new` in verify.yaml. In these folders a change passes only when the file is new.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { runTest } from "#core/testing/run-test.js";
import { newTo } from "#core/path-glob.js";
import { gitChildEnv } from "#git/git-env.js";
import { PlatformLive } from "#git/platform.js";
import { parseVerifyContract } from "#verify/contract.js";
import { VerifyLive } from "#verify/live.js";
import { runVerifyContract, type VerifyContractResult } from "#verify/run.js";

const git = (cwd: string, ...args: string[]): void => {
  const r = spawnSync("git", ["-c", "user.name=x", "-c", "user.email=x@example.org", "-c", "commit.gpgsign=false", ...args], { cwd, env: gitChildEnv(), encoding: "utf8" });
  assert.equal(r.status, 0, `git ${args.join(" ")}: ${r.stderr}`);
};
const SCOPE = "scope: { allowed_paths: [src/big.ts], allow_new: [src/parts/] }";
/** A repository with `scope` in its verify.yaml, and what verify says about `script` on a branch, committed or not. */
function repo(scope: string): string {
  const dest = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "og-verify-new-")));
  const files = { "src/big.ts": "OLD\n", "src/parts/y.ts": "OLD\n", "src/parts/deep/z.ts": "OLD\n", "verify.yaml": `schema: opengantry.verify.v1\n${scope}\n` };
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dest, rel)), { recursive: true });
    fs.writeFileSync(path.join(dest, rel), text);
  }
  git(dest, "init", "-q", "-b", "main");
  git(dest, "add", "-A");
  git(dest, "commit", "-qm", "base");
  return dest;
}
function sh(dest: string, script: string): void {
  assert.equal(spawnSync("sh", ["-c", script], { cwd: dest }).status, 0, script);
}
async function judge(dest: string, script: string, contract?: string): Promise<VerifyContractResult> {
  git(dest, "checkout", "-q", "-B", "work", "main");
  sh(dest, script);
  const open = await runTest(runVerifyContract({ cwd: dest, base: "main", mode: "worktree", ...(contract ? { contract } : {}) }), VerifyLive);
  git(dest, "add", "-A");
  git(dest, "commit", "-qm", "work");
  const done = await runTest(runVerifyContract({ cwd: dest, base: "main", ...(contract ? { contract } : {}) }), VerifyLive);
  assert.deepEqual([open.paths, open.problems], [done.paths, done.problems], `--worktree says the same: ${script}`);
  return done;
}

test("allow_new: a new file passes; one that was there does not, whatever happened to it", async () => {
  const dest = repo(SCOPE);
  assert.deepEqual((await judge(dest, "echo N > src/big.ts; echo N > src/parts/x.ts; mkdir src/parts/new; echo N > src/parts/new/a.ts")).problems, []);
  const cases: [script: string, outside: string[]][] = [
    ["echo E > src/parts/y.ts", ["src/parts/y.ts"]],
    ["rm src/parts/y.ts", ["src/parts/y.ts"]],
    ["mv src/parts/y.ts src/parts/moved.ts", ["src/parts/y.ts"]],
    ["chmod +x src/parts/y.ts", ["src/parts/y.ts"]],
    ["rm src/parts/y.ts; echo E > src/parts/y.ts", ["src/parts/y.ts"]],
    ["rm src/parts/y.ts; mkdir src/parts/y.ts; echo N > src/parts/y.ts/a.ts", ["src/parts/y.ts", "src/parts/y.ts/a.ts"]],
    ["rm -r src/parts/deep; echo N > src/parts/deep", ["src/parts/deep", "src/parts/deep/z.ts"]],
  ];
  for (const [script, outside] of cases) {
    const r = await judge(dest, script);
    assert.deepEqual([r.status, r.paths.outside], ["fail", outside], script);
    assert.deepEqual(r.problems, [`${String(outside.length)} changed file(s) that were there before, or in the place of one; allow_new takes new files only: ${outside.join(", ")}`]);
  }
  const both = await judge(dest, "echo E > src/parts/y.ts; echo N > other.ts");
  assert.deepEqual(both.problems.map((p) => p.split(":")[0]), ["1 changed file(s) outside allowed_paths", "1 changed file(s) that were there before, or in the place of one; allow_new takes new files only"]);
});

test("allow_new: what is new is measured where the branch left the base", async () => {
  const dest = repo(SCOPE);
  git(dest, "checkout", "-q", "-b", "work");
  sh(dest, "echo MINE > src/parts/x.ts");
  git(dest, "add", "-A");
  git(dest, "commit", "-qm", "work");
  git(dest, "checkout", "-q", "main");
  sh(dest, "echo THEIRS > src/parts/x.ts");
  git(dest, "add", "-A");
  git(dest, "commit", "-qm", "main moved on");
  git(dest, "checkout", "-q", "work");
  assert.deepEqual((await runTest(runVerifyContract({ cwd: dest, base: "main" }), VerifyLive)).problems, []);
});

test("allow_new without the commit where the branch left the base: refused, not guessed", async () => {
  const dest = repo(SCOPE);
  git(dest, "checkout", "-q", "-b", "work");
  sh(dest, "echo E > src/parts/y.ts");
  git(dest, "commit", "-qam", "work");
  git(dest, "checkout", "-q", "main");
  git(dest, "rm", "-q", "src/parts/y.ts");
  git(dest, "commit", "-qm", "main removed it");
  const shallow = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "og-verify-new-shallow-")), "clone");
  git(dest, "clone", "-q", "--depth", "1", "--no-single-branch", "--branch", "work", `file://${dest}`, shallow);
  for (const mode of ["worktree", "full"] as const) await assert.rejects(runTest(runVerifyContract({ cwd: shallow, base: "origin/main", mode }), VerifyLive), (e: { gxtCode?: string; exitCode?: number }) => /^GXT_VERIFY_(?:BASE_INVALID|GIT_FAILED)$/.test(e.gxtCode ?? "") && e.exitCode === 2, mode);
});

test("allow_new: a repository inside the folder is judged alike before and after it is added; allowed_paths over the folder wins", async () => {
  const dest = repo(SCOPE);
  const inner = "mkdir -p src/parts/y.ts; git init -q src/parts/y.ts; git -C src/parts/y.ts -c user.name=x -c user.email=x@example.org -c commit.gpgsign=false commit -q --allow-empty -m x";
  assert.deepEqual((await judge(dest, `rm src/parts/y.ts; ${inner}`)).status, "fail");
  // At the folder's own name it is no new file in the folder; below it, it is one. The same with and without `git add`.
  const nested = (at: string) => `mkdir -p ${at}; git init -q ${at}; git -C ${at} -c user.name=x -c user.email=x@example.org -c commit.gpgsign=false commit -q --allow-empty -m x`;
  for (const [at, outside] of [["lib/new", ["lib/new"]], ["lib/new/one", []]] as const) {
    const root = repo("scope: { allow_new: [lib/new] }");
    git(root, "checkout", "-q", "-B", "work", "main");
    sh(root, nested(at));
    const seen = async (mode: "worktree" | "full") => (await runTest(runVerifyContract({ cwd: root, base: "main", mode }), VerifyLive)).paths.outside.map((p) => p.replace(/\/$/, ""));
    const loose = await seen("worktree");
    git(root, "add", "-A");
    const staged = await seen("worktree");
    git(root, "commit", "-qm", "work");
    assert.deepEqual([loose, staged, await seen("full")], [outside, outside, outside], at);
  }
  const over = repo("scope: { allowed_paths: [src], allow_new: [src/parts] }");
  assert.deepEqual((await judge(over, "echo E > src/parts/y.ts")).problems, []);
});

test("allow_new alone, with forbidden_paths, for the whole repository, empty, and in a task contract", async () => {
  const alone = repo("scope: { allow_new: [src/parts] }");
  assert.deepEqual((await judge(alone, "echo N > src/parts/x.ts")).problems, []);
  assert.deepEqual((await judge(alone, "echo N > src/big.ts; echo N > other.ts")).paths.outside, ["other.ts", "src/big.ts"], "nothing else may change");
  const forbidden = await judge(repo("scope: { allow_new: [src/parts], forbidden_paths: ['**/*.lock'] }"), "echo N > src/parts/a.lock");
  assert.deepEqual([forbidden.paths.outside, forbidden.paths.forbidden], [[], ["src/parts/a.lock"]]);
  const all = repo("scope: { allow_new: [.] }");
  assert.deepEqual((await judge(all, "echo N > anywhere.ts")).problems, []);
  assert.deepEqual((await judge(all, "echo E > src/big.ts")).paths.outside, ["src/big.ts"]);
  assert.deepEqual((await judge(repo("scope: { allow_new: [] }"), "echo N > x.ts")).paths.outside, ["x.ts"], "an empty list opens nothing");
  // The repository's own verify.yaml binds a task contract by forbidden_paths; its allow_new does not add to the task's.
  const task = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "og-verify-new-task-")), "verify.yaml");
  fs.writeFileSync(task, "schema: opengantry.verify.v1\nscope: { allow_new: [src/parts] }\n");
  const bound = await judge(repo("scope: { allow_new: [docs], forbidden_paths: [src/parts/deep] }"), "mkdir docs; echo N > docs/a.md; echo N > src/parts/deep/b.ts; echo N > src/parts/x.ts", task);
  assert.deepEqual([bound.paths.outside, bound.paths.forbidden], [["docs/a.md"], ["src/parts/deep/b.ts"]]);
});

test("allow_new names folders: a pattern or a path outside is refused, gate.json has no such key, and older contracts parse as before", async () => {
  const parse = (text: string, file = "verify.yaml") => runTest(parseVerifyContract(text, file), PlatformLive);
  for (const [dir, why] of [["src/*", /allow_new\[0\]: src\/\* is a pattern; name the folder/], ["src/part?", /allow_new\[0\]: src\/part\? is a pattern/], ["../x", /allow_new\[0\] must be a repository-relative path/], ["/x", /allow_new\[0\] must be/]] as const) await assert.rejects(parse(`schema: opengantry.verify.v1\nscope: { allow_new: ['${dir}'] }\n`), why);
  for (const none of ["", " null", " ~"]) await assert.rejects(parse(`schema: opengantry.verify.v1\nscope:\n  allow_new:${none}\n`), /scope\.allow_new is empty: list folders, or \[\] for none/);
  const spelled = await parse("schema: opengantry.verify.v1\nscope: { allow_new: ['././src//parts//', './', 'a\\b'] }\n");
  assert.deepEqual(spelled.allowNew, ["src/parts", ".", "a/b"]);
  await assert.rejects(parse(JSON.stringify({ schema: "opengantry.gate.v1", allow_new: ["src"] }), "gate.json"), /unknown key "allow_new"/);
  const older = await parse("schema: opengantry.verify.v1\nscope: { allowed_paths: [src] }\n");
  assert.deepEqual([older.allowedPaths, older.allowNew], [["src"], null]);
});

test("newTo: names, names above and folders of names are not new", () => {
  const isNew = newTo(["a.ts", "src/parts/y.ts", "src/line\nbreak/z.ts"]);
  assert.deepEqual(["a.ts", "a.ts/b", "src", "src/parts", "src/parts/y.ts/z", "src/line\nbreak"].map(isNew), [false, false, false, false, false, false]);
  assert.deepEqual(["b.ts", "src/x.ts", "src/parts/x.ts", "src/parts/deep/x.ts", "src/part"].map(isNew), [true, true, true, true, true]);
});

test("a path of the contract covers a file in either Unicode form, and allow_new takes none that is there in the other (MSN-0545)", async () => {
  const C = (s: string): string => s.normalize("NFC");
  const D = (s: string): string => s.normalize("NFD");
  const seen = process.platform === "darwin" ? C : String; // one file there, and git names it as it knows it
  for (const [rule, name] of [[C, C], [C, D], [D, C], [D, D]] as const) {
    const [there, twin] = [name("prüfung/schlüssel.txt"), (name === C ? D : C)("prüfung/schlüssel.txt")];
    const start = async (scope: string, edit: string) => {
      const dest = repo(scope);
      sh(dest, `mkdir -p "$(dirname "${there}")"; echo OLD > "${there}"`);
      git(dest, "add", "-A");
      git(dest, "commit", "-qm", "names");
      return judge(dest, `mkdir -p "$(dirname "${edit}")"; echo E > "${edit}"`);
    };
    for (const edit of [there, twin]) {
      assert.deepEqual((await start(`scope: { forbidden_paths: ["${rule("prüfung")}"] }`, edit)).paths.forbidden.map(seen), [seen(edit)]);
      assert.deepEqual((await start(`scope: { allowed_paths: ["${rule("prüfung")}"] }`, edit)).paths.outside, []);
      assert.deepEqual((await start(`scope: { allow_new: ["${rule("prüfung")}"] }`, edit)).paths.outside.map(seen), [seen(edit)]);
    }
    assert.deepEqual((await start(`scope: { allow_new: ["${rule("prüfung")}"] }`, name("prüfung/größe.txt"))).problems, []);
  }
});
