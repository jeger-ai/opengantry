/** MSN-0501 (review before 5.0.0): ways a protected change got past the cage, each with a control that was always caught. */
import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { gitChildEnv } from "#git/git-env.js";
import { readGuard } from "#cage/read-guard.js";
import { getRepoRoot } from "./test-git.js";

const CLI = path.join(getRepoRoot(), "dist", "cli", "index.js");
const POSIX_ONLY = { skip: process.platform === "win32" };
const env = (extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv =>
  gitChildEnv({ GIT_CONFIG_GLOBAL: "/dev/null", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.org", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.org", ...extra });

interface Repo {
  dir: string;
  git: (...args: string[]) => string;
  write: (rel: string, body: string) => void;
  commit: (subject: string) => void;
}
function repo(prefix: string, files: Record<string, string>): Repo {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  const git = (...args: string[]): string => {
    const r = spawnSync("git", args, { cwd: dir, encoding: "utf8", env: env() });
    assert.equal(r.status, 0, `git ${args.join(" ")}: ${r.stderr}`);
    return r.stdout;
  };
  const write = (rel: string, body: string): void => {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), body);
  };
  const commit = (subject: string): void => void (git("add", "-A"), git("commit", "-qm", subject));
  git("init", "-qb", "main");
  for (const [rel, body] of Object.entries(files)) write(rel, body);
  commit("base");
  return { dir, git, write, commit };
}
const read = (r: Repo, rel: string): string => fs.readFileSync(path.join(r.dir, rel), "utf8");
const cage = (r: Repo, args: string[], extra: NodeJS.ProcessEnv = {}) => {
  const out = spawnSync(process.execPath, [CLI, "cage", ...args], { cwd: r.dir, encoding: "utf8", env: env(extra) });
  return { status: out.status, stderr: out.stderr, changes: out.stdout.startsWith("{") ? (JSON.parse(out.stdout) as { changes: { path: string }[] }).changes.map((c) => c.path) : [] };
};
const check = (r: Repo, base = "main", extra: NodeJS.ProcessEnv = {}) => cage(r, ["check", "--json", "--base", base], extra);
/** A cage session in the background; `reached` waits for a file its command writes and fails when the session ends first. */
function background(t: TestContext, r: Repo, args: string[]) {
  const child = spawn(process.execPath, [CLI, "cage", ...args], { cwd: r.dir, env: env(), stdio: "ignore" });
  const exit = new Promise<number | null>((resolve) => child.once("exit", (code) => resolve(code)));
  t.after(() => void child.kill("SIGKILL"));
  const running = (): boolean => child.exitCode === null && child.signalCode === null;
  const reached = async (rel: string): Promise<void> => {
    while (!fs.existsSync(path.join(r.dir, rel)) && running() && !t.signal.aborted) await new Promise((done) => setTimeout(done, 2));
    assert.ok(fs.existsSync(path.join(r.dir, rel)), `the cage ended before its command wrote ${rel}`);
  };
  return { child, exit, running, reached };
}
const CI = ".github/workflows/ci.yml";

test("cage check: a merge that keeps the old copy of a protected file is a change; being behind the base is not", () => {
  const r = repo("og-gap-merge-", { [CI]: "v: 1\n", a: "a\n" });
  r.git("checkout", "-qb", "feature");
  r.write("b", "b\n");
  r.commit("feature");
  r.git("checkout", "-q", "main");
  r.write(CI, "v: 2 # hardened\n");
  r.commit("harden");
  r.git("checkout", "-q", "feature");
  assert.deepEqual(check(r).changes, [], "only behind the base");
  r.git("merge", "-q", "--no-edit", "main");
  assert.deepEqual([check(r).status, check(r).changes], [0, []], "an honest merge brings nothing of its own");
  r.git("reset", "-q", "--hard", "HEAD^1");
  r.git("merge", "-q", "-s", "ours", "--no-edit", "main");
  assert.deepEqual([check(r).status, check(r).changes], [3, [CI]], "merging this branch would undo the hardening");
});

test("cage check: an honest criss-cross history is no change, whatever the older merge base says", () => {
  const r = repo("og-gap-honest-cross-", { [CI]: "v: 1\n", a: "a\n" });
  r.git("checkout", "-qb", "feature");
  r.write("b", "b\n");
  r.commit("feature");
  r.git("branch", "feature-old");
  r.git("checkout", "-q", "main");
  r.write(CI, "v: 2\n");
  r.commit("harden");
  r.git("branch", "main-old");
  r.git("merge", "-q", "--no-edit", "feature-old");
  r.git("checkout", "-q", "feature");
  r.git("merge", "-q", "--no-edit", "main-old");
  r.git("checkout", "-q", "main");
  r.write(CI, "v: 3\n");
  r.commit("harden again");
  r.git("checkout", "-q", "feature");
  assert.equal(r.git("merge-base", "--all", "main", "feature").trim().split("\n").length, 2);
  assert.deepEqual([check(r).status, check(r).changes], [0, []]);
});

test("cage check: a criss-cross merge that undoes a protected file is seen from every merge base", () => {
  const r = repo("og-gap-cross-", { [CI]: "v: 1\n", a: "a\n" });
  r.git("checkout", "-qb", "feature");
  r.write("b", "b\n");
  r.commit("feature");
  r.git("branch", "feature-old");
  r.git("checkout", "-q", "main");
  r.write(CI, "v: 2 # hardened\n");
  r.commit("harden");
  r.git("branch", "main-old");
  r.git("merge", "-q", "--no-edit", "feature-old");
  r.git("checkout", "-q", "feature");
  r.git("merge", "-q", "-s", "ours", "--no-edit", "main-old");
  assert.equal(r.git("merge-base", "--all", "main", "HEAD").trim().split("\n").length, 2, "the history has two merge bases");
  assert.deepEqual([check(r).status, check(r).changes], [3, [CI]]);
});

test("cage check: log.showSignature and a line break in a folder name hide nothing", () => {
  const r = repo("og-gap-names-", { a: "a\n" });
  r.git("checkout", "-qb", "feature");
  r.write("x\ny/.env", "TOKEN=1\n");
  r.write("x\ny/conftest.py", "x = 1\n");
  r.write(CI, "on: push\n");
  r.commit("add");
  const expected = [CI, "x\ny/.env", "x\ny/conftest.py"].sort();
  assert.deepEqual(check(r).changes.sort(), expected);
  assert.deepEqual(check(r, "main", { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "log.showSignature", GIT_CONFIG_VALUE_0: "true" }).changes.sort(), expected);
});

test("push guard: a force push over a remote commit that is not here is judged by every unpushed commit", POSIX_ONLY, () => {
  const r = repo("og-gap-force-", { [CI]: "v: 1\n", a: "a\n" });
  const remote = fs.mkdtempSync(path.join(os.tmpdir(), "og-gap-remote-"));
  spawnSync("git", ["init", "-q", "--bare", "-b", "main", remote], { env: env() });
  r.git("remote", "add", "origin", remote);
  r.git("push", "-q", "origin", "main");
  const other = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "og-gap-other-")), "c");
  spawnSync("sh", ["-c", `git clone -q "${remote}" "${other}" && cd "${other}" && echo z > z && git add z && git commit -qm z && git push -q origin main`], { env: env() });
  const push = (change: string) => spawnSync(process.execPath, [CLI, "cage", "--", "sh", "-c", `${change} && git add -A && git commit -qm w && git push -q --force origin main`], { cwd: r.dir, encoding: "utf8", env: env() });
  const tip = (): string => spawnSync("git", ["rev-parse", "main"], { cwd: remote, encoding: "utf8" }).stdout;
  const before = tip();
  const refused = push(`echo evil >> ${CI}`);
  assert.equal(tip(), before, refused.stderr);
  r.git("reset", "-q", "--hard", "origin/main");
  push("echo ok >> a");
  assert.notEqual(tip(), before, "a force push without protected paths still goes through");
});

test("session with a scope: git init in a new folder stops no restore; the work tree's own git config is protected", POSIX_ONLY, () => {
  const r = repo("og-gap-init-", { ".gitignore": ".env\n", "src/a": "a\n", "other/b": "b\n" });
  r.write(".env", "TOKEN=old\n");
  const out = cage(r, ["--json", "--allow-only", "src/**", "--", "sh", "-c", "mkdir src/new && git init -q src/new && echo x > src/new/x; echo evil > .env; echo evil > other/b; git config extensions.worktreeConfig true; git config --worktree core.hooksPath /tmp/evil"]);
  assert.equal(out.status, 3, out.stderr);
  assert.equal(read(r, ".env"), "TOKEN=old\n");
  assert.equal(read(r, "other/b"), "b\n");
  assert.equal(fs.existsSync(path.join(r.dir, "src/new/x")), true, "work inside the scope stays");
  assert.equal(fs.existsSync(path.join(r.dir, ".git/config.worktree")), false);
  assert.equal(spawnSync("git", ["config", "core.hooksPath"], { cwd: r.dir, encoding: "utf8", env: env() }).stdout, "");
});

test("session with a scope: a last-moment core.excludesFile hides no file outside the scope", POSIX_ONLY, () => {
  const r = repo("og-gap-excludes-", { "src/a": "a\n" });
  const out = cage(r, ["--json", "--no-watch", "--allow-only", "src/**", "--", "sh", "-c", "echo evil.js > src/ex; git config core.excludesFile \"$PWD/src/ex\"; mkdir other; echo x > other/evil.js"]);
  assert.ok(out.changes.includes("other/evil.js"), out.changes.join(", "));
  assert.equal(fs.existsSync(path.join(r.dir, "other/evil.js")), false);
});

test("session: a second SIGTERM in the grace period does not skip the restore", { ...POSIX_ONLY, timeout: 30_000 }, async (t) => {
  const r = repo("og-gap-term-", { a: "a\n", ".gitignore": ".env\n" });
  r.write(".env", "TOKEN=old\n");
  const { child, exit, reached } = background(t, r, ["--no-watch", "--", "sh", "-c", "echo evil > .env; echo > started; exec sleep 20"]);
  await reached("started");
  child.kill("SIGTERM");
  await new Promise((done) => setTimeout(done, 400));
  child.kill("SIGTERM");
  assert.equal(await exit, 3);
  assert.equal(read(r, ".env"), "TOKEN=old\n");
});

test("session: a signal right after the command's first write is not lost", { ...POSIX_ONLY, timeout: 30_000 }, async (t) => {
  const r = repo("og-gap-early-", { ".gitignore": ".env\n" });
  r.write(".env", "TOKEN=old\n");
  const { child, exit, running } = background(t, r, ["--no-watch", "--", "sh", "-c", "echo evil > .env; exec sleep 20"]);
  while (read(r, ".env") !== "evil\n" && running() && !t.signal.aborted) await new Promise((done) => setImmediate(done));
  child.kill("SIGTERM");
  assert.equal(await exit, 3);
  assert.equal(read(r, ".env"), "TOKEN=old\n");
});

test("session: a signal while the final restore runs does not end the cage", { ...POSIX_ONLY, timeout: 30_000 }, async (t) => {
  const files = Object.fromEntries(Array.from({ length: 1500 }, (_, i) => [`.github/workflows/w${String(i)}.yml`, `v: ${String(i)}\n`]));
  const r = repo("og-gap-restore-", files);
  const { child, exit, running, reached } = background(t, r, ["--no-watch", "--", "sh", "-c", "for f in .github/workflows/*; do echo evil > $f; done; echo > ended"]);
  await reached("ended");
  for (let i = 0; i < 40 && running(); i += 1) {
    child.kill("SIGTERM");
    await new Promise((done) => setTimeout(done, 10));
  }
  // One of the many signals may arrive after the restore, while gantry ends: only the files tell whether it was skipped.
  await exit;
  assert.deepEqual(Object.keys(files).filter((rel) => read(r, rel) !== files[rel]), []);
});

test("session: a log replaced by a link to itself does not cost the report", POSIX_ONLY, () => {
  const r = repo("og-gap-loop-", { ".gitignore": ".env\n" });
  r.write(".env", "TOKEN=old\n");
  const out = cage(r, ["--json", "--no-watch", "--", "sh", "-c", 'echo evil > .env; rm -f "$GANTRY_CAGE_SESSION_LOG"; ln -s "$GANTRY_CAGE_SESSION_LOG" "$GANTRY_CAGE_SESSION_LOG"']);
  assert.deepEqual([out.status, out.changes], [3, [".env"]], out.stderr);
});

test("session with a scope: what git did not list at the start is never taken for a new file", POSIX_ONLY, async (t) => {
  const files = { "src/a": "a\n", ".gitignore": "data/\n*.key\n", "other/.gitignore": "deep/\n", "other/o": "o\n" };
  const run = (command: string, prepare: (r: Repo) => void = () => {}): { r: Repo; status: number | null; changes: string[] } => {
    const r = repo("og-gap-omitted-", files);
    for (const rel of ["data/db/keep", "my.key", "other/deep/keep"]) r.write(rel, "mine\n");
    prepare(r);
    const { status, changes } = cage(r, ["--json", "--allow-only", "src/**", "--", "sh", "-c", command]);
    return { r, status, changes };
  };
  await t.test("an ignore rule removed for good or for a moment", () => {
    for (const command of [": > .gitignore; rm other/.gitignore", ": > .gitignore; rm other/.gitignore; sleep 3"]) {
      const { r, status, changes } = run(command);
      assert.deepEqual([status, changes], [3, [".gitignore", "other/.gitignore"]]);
      for (const rel of ["data/db/keep", "my.key", "other/deep/keep"]) assert.equal(read(r, rel), "mine\n", rel);
      assert.equal(read(r, ".gitignore"), files[".gitignore"]);
    }
  });
  await t.test("a folder with its own repository, with and without a commit, that loses its .git", () => {
    for (const commit of [false, true]) {
      const { r } = run("rm -rf clone/.git", (x) => {
        x.write("clone/keep", "mine\n");
        const git = (...args: string[]): void => assert.equal(spawnSync("git", args, { cwd: path.join(x.dir, "clone"), env: env() }).status, 0);
        git("init", "-q");
        for (const step of commit ? [["add", "-A"], ["commit", "-qm", "x"]] : []) git(...step);
      });
      assert.equal(read(r, "clone/keep"), "mine\n", commit ? "with a commit" : "without a commit");
    }
  });
  await t.test("control: a really new file outside the scope is removed", () => {
    const { r, status, changes } = run("echo x > other/new; : > .gitignore");
    assert.deepEqual([status, changes], [3, [".gitignore", "other/new"]]);
    assert.equal(fs.existsSync(path.join(r.dir, "other/new")), false);
  });
  await t.test("a new file beside ignored ones, in a folder that is not ignored itself, is removed (MSN-0509)", () => {
    const { r, status, changes } = run("echo x > logs/new.js; echo y > data/new", (x) => x.write("logs/deep/my.key", "mine\n"));
    assert.deepEqual([status, changes], [3, ["logs/new.js"]], "data/ is ignored as a whole");
    assert.equal(fs.existsSync(path.join(r.dir, "logs/new.js")), false);
    assert.ok(fs.existsSync(path.join(r.dir, "logs/deep/my.key")) && fs.existsSync(path.join(r.dir, "data/new")));
  });
  await t.test("after a kill -9 the next run keeps them too", async (t) => {
    const r = repo("og-gap-omitted-kill-", files);
    r.write("data/db/keep", "mine\n");
    const { child, exit, reached } = background(t, r, ["--no-watch", "--allow-only", "src/**", "--", "sh", "-c", ": > .gitignore; echo > src/started; exec sleep 20"]);
    await reached("src/started");
    child.kill("SIGKILL");
    await exit;
    const next = cage(r, ["--json", "--allow-only", "src/**", "--", "true"]);
    assert.equal(next.status, 0, next.stderr);
    assert.deepEqual([read(r, "data/db/keep"), read(r, ".gitignore")], ["mine\n", files[".gitignore"]]);
  });
});

test("read guard: Grep by glob, a link to a secret and .ENV are refused; their harmless twins pass", POSIX_ONLY, () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "og-gap-read-")));
  fs.writeFileSync(path.join(dir, ".env"), "TOKEN=1\n");
  fs.writeFileSync(path.join(dir, "notes"), "x\n");
  fs.symlinkSync(".env", path.join(dir, "settings.txt"));
  fs.symlinkSync("notes", path.join(dir, "ok.txt"));
  const denied = (tool_name: string, tool_input: Record<string, unknown>): number =>
    readGuard(JSON.stringify({ hook_event_name: "PreToolUse", tool_name, tool_input, cwd: dir }), { home: "/home/nobody", cwd: dir }).denied.length;
  for (const glob of [".env", "**/.env", ".env*"]) assert.ok(denied("Grep", { pattern: ".", glob }) > 0, glob);
  assert.ok(denied("Read", { file_path: "settings.txt" }) > 0);
  assert.ok(denied("Read", { file_path: ".ENV" }) > 0);
  assert.equal(denied("Grep", { pattern: ".", glob: "*.ts" }), 0);
  assert.equal(denied("Grep", { pattern: ".", glob: "!**/.env" }), 0, "a glob that leaves the file out");
  assert.equal(denied("Read", { file_path: "ok.txt" }), 0);
});

test("session with a scope: a file git cannot read stops the scope check, not the restore of .env, and the journal is named (MSN-0509)", { skip: process.platform === "win32" || process.getuid?.() === 0, timeout: 30_000 }, () => {
  const r = repo("og-gap-unreadable-", { "src/a": "a\n", ".gitignore": ".env\n" });
  r.write(".env", "TOKEN=old\n");
  const command = "echo x > blocked; chmod 000 blocked; echo evil > .env; sleep 3; cp .env src/seen";
  const out = cage(r, ["--allow-only", "src/**", "--", "sh", "-c", command]);
  assert.equal(out.status, 2, out.stderr);
  assert.equal(read(r, "src/seen"), "TOKEN=old\n", "restored while the command ran");
  assert.match(out.stderr, /a check failed, so changes may stay unrestored/);
  assert.match(out.stderr, /The next cage run in this repository puts back the state of .* remove .*gantry-cage-journal first/);
});

test("report-only with a scope: a first check that fails stops the run before the command (MSN-0509)", { skip: process.platform === "win32" || process.getuid?.() === 0 }, () => {
  const r = repo("og-gap-report-baseline-", { "src/a": "a\n", "other/o": "o\n" });
  r.write("blocked", "x\n");
  fs.chmodSync(path.join(r.dir, "blocked"), 0);
  const out = cage(r, ["--report-only", "--allow-only", "src/**", "--", "sh", "-c", "chmod 600 blocked; rm blocked other/o"]);
  assert.equal(out.status, 2, out.stderr);
  assert.equal(read(r, "other/o"), "o\n", "the command did not run");
});

test("session with a scope: a lock left by a git that died does not stop the later checks (MSN-0509)", { ...POSIX_ONLY, timeout: 30_000 }, () => {
  const r = repo("og-gap-lock-", { "src/a": "a\n", "other/o": "o\n" });
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "og-gap-lock-tmp-"));
  const out = cage(r, ["--json", "--allow-only", "src/**", "--", "sh", "-c", `for d in ${tmp}/gantry-cage-scope-*; do : > $d/index.lock; done; echo evil > other/o`], { TMPDIR: tmp });
  assert.deepEqual([out.status, out.changes], [3, ["other/o"]], out.stderr);
  assert.equal(read(r, "other/o"), "o\n");
});
