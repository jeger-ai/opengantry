// MSN-0539 (issue #409): `--allow-new <dir>`. Files may be added there; one that was there at the start stays protected.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import { spawn, spawnSync } from "node:child_process";
import { runTest } from "#core/testing/run-test.js";
import { CagePlatformLive, PlatformLive } from "#git/platform.js";
import { gitChildEnv } from "#git/git-env.js";
import { resolveCageJournalDirEffect } from "#cage/cage-journal.js";
import { runCageWatchEffect } from "#cage/cage-watch-run.js";
import { getRepoRoot } from "./test-git.js";

const CLI = path.join(getRepoRoot(), "dist", "cli", "index.js");
const POSIX_ONLY = { skip: process.platform === "win32" };
const gantry = (cwd: string, ...args: string[]) => spawnSync(process.execPath, [CLI, ...args], { cwd, encoding: "utf8", env: gitChildEnv() });
const git = (cwd: string, ...args: string[]): string => {
  const r = spawnSync("git", ["-c", "user.name=x", "-c", "user.email=x@example.org", "-c", "commit.gpgsign=false", ...args], { cwd, env: gitChildEnv(), encoding: "utf8" });
  assert.equal(r.status, 0, `git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
};
const read = (dest: string, rel: string): string | null => (fs.existsSync(path.join(dest, rel)) ? fs.readFileSync(path.join(dest, rel), "utf8") : null);

const PLAN = "# Plan\n\n#### Step 1: split\n\n**Files to create**: none\n\n**Files to modify**: `src/big.ts`\n\n**Files to delete**: none\n";
/** src/big.ts may change; src/parts holds files that may not, one of them untracked. */
function repo(name: string, config?: string): string {
  const dest = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `og-allow-new-${name}-`)));
  const files: Record<string, string> = { "src/big.ts": "OLD\n", "src/parts/y.ts": "OLD\n", "src/parts/deep/z.ts": "OLD\n", "src/main.ts": "OLD\n", "plan.md": PLAN, ".gitignore": "*.log\n", ...(config ? { ".cage.yaml": config } : {}) };
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dest, rel)), { recursive: true });
    fs.writeFileSync(path.join(dest, rel), text);
  }
  git(dest, "init", "-q", "-b", "main");
  git(dest, "add", "-A");
  git(dest, "commit", "-qm", "base");
  git(dest, "branch", "start");
  fs.writeFileSync(path.join(dest, "src/parts/draft.ts"), "OLD\n");
  return dest;
}
const FLAGS = ["--allow-only", "src/big.ts", "--allow-new", "src/parts"];
interface Report {
  scope_sources: unknown;
  watch: { live_restores: number };
  changes: { path: string; kind: string; rule: string; outcome?: string }[];
}
/** The report on stdout; when there is none, the error shows what the command said. */
const report = (r: { stdout: string; stderr: string }): Report => {
  try {
    return JSON.parse(r.stdout) as Report;
  } catch {
    throw new Error(`no report on stdout: ${r.stdout}\n${r.stderr}`);
  }
};
const changes = (r: { stdout: string; stderr: string }): string[] => report(r).changes.map((c) => [c.path, ...(c.kind ? [c.kind] : []), c.rule].join(" "));

/** Every way to touch the folder: what is new stays, what was there comes back. */
const WORK = [
  "echo NEW > src/big.ts",
  "echo NEW > src/parts/x.ts; echo MORE >> src/parts/x.ts",
  "mkdir -p src/parts/new/deep; echo NEW > src/parts/new/deep/a.ts",
  "echo gone > src/parts/tmp.ts; rm src/parts/tmp.ts",
  "echo EVIL > src/parts/y.ts",
  "echo EVIL > src/parts/draft.ts",
  "mv src/parts/deep/z.ts src/parts/moved.ts",
  "echo EVIL > src/main.ts",
  "echo NEW > src/other.ts",
  "echo K=1 > src/parts/.env",
].join("; ");
const RESULT = { "src/big.ts": "NEW\n", "src/parts/x.ts": "NEW\nMORE\n", "src/parts/new/deep/a.ts": "NEW\n", "src/parts/moved.ts": "OLD\n", "src/parts/y.ts": "OLD\n", "src/parts/draft.ts": "OLD\n", "src/parts/deep/z.ts": "OLD\n", "src/main.ts": "OLD\n", "src/other.ts": null, "src/parts/.env": null };
const UNDONE = ["src/main.ts modified out_of_scope", "src/other.ts added out_of_scope", "src/parts/.env added secrets", "src/parts/deep/z.ts deleted out_of_scope", "src/parts/draft.ts modified out_of_scope", "src/parts/y.ts modified out_of_scope"];
const same = (dest: string, said: string): void => assert.deepEqual(Object.fromEntries(Object.keys(RESULT).map((f) => [f, read(dest, f)])), RESULT, said);

test("a session with --allow-new keeps new files and restores the ones that were there: at the end, live, and after kill -9", POSIX_ONLY, async () => {
  for (const live of [false, true]) {
    const dest = repo(`session-${String(live)}`);
    const wait = live ? "; for i in $(seq 200); do [ \"$(cat src/parts/y.ts)\" = OLD ] && [ -f src/parts/deep/z.ts ] && [ ! -e src/other.ts ] && break; sleep 0.1; done" : "";
    const r = gantry(dest, "cage", ...(live ? [] : ["--no-watch"]), "--json", ...FLAGS, "--", "sh", "-c", WORK + wait);
    assert.deepEqual([r.status, changes(r)], [3, UNDONE], r.stdout + r.stderr);
    assert.equal(report(r).watch.live_restores >= UNDONE.length, live, "restored while the command ran");
    assert.deepEqual(report(r).scope_sources, { cage_yaml: null, flag: ["src/big.ts"], allow_new: ["src/parts"] });
    same(dest, r.stderr);
  }
  const dest = repo("killed");
  const journal = await runTest(resolveCageJournalDirEffect(dest), PlatformLive);
  const child = spawn(process.execPath, [CLI, "cage", "--no-watch", ...FLAGS, "--", "sh", "-c", `${WORK}; touch src/parts/ready; sleep 60`], { cwd: dest, env: gitChildEnv(), stdio: "ignore" });
  const ended = new Promise((resolve) => child.once("exit", resolve));
  const pids = path.join(journal, "pids.json");
  for (let i = 0; i < 600 && !(fs.existsSync(path.join(dest, "src/parts/ready")) && fs.existsSync(pids) && fs.readFileSync(pids, "utf8").includes('"pid"')); i++) await new Promise((r) => setTimeout(r, 50));
  child.kill("SIGKILL");
  await ended;
  assert.equal(read(dest, "src/parts/y.ts"), "EVIL\n");
  // Recovery works by the rules of the session that was killed, not by those of the next one.
  const next = gantry(dest, "cage", "--", "true");
  assert.equal(next.status, 0, next.stderr);
  same(dest, next.stderr);
});

test("--report-only leaves a new file out of the report too, and names the ones that were there", POSIX_ONLY, () => {
  const dest = repo("report");
  const r = gantry(dest, "cage", "--report-only", "--no-watch", "--json", ...FLAGS, "--", "sh", "-c", WORK);
  assert.deepEqual([r.status, changes(r)], [3, UNDONE], r.stdout + r.stderr);
  assert.equal(read(dest, "src/parts/y.ts"), "EVIL\n", "it only reports");
  const fine = gantry(repo("report-new"), "cage", "--report-only", "--json", ...FLAGS, "--", "sh", "-c", "echo N > src/parts/x.ts");
  assert.deepEqual([fine.status, changes(fine)], [0, []], fine.stderr);
});

test("no way around it: written again after rm, a folder in place of a file, a file in place of a folder", POSIX_ONLY, () => {
  const dest = repo("around");
  const r = gantry(dest, "cage", "--no-watch", "--json", ...FLAGS, "--", "sh", "-c", "rm src/parts/y.ts; echo EVIL > src/parts/y.ts; rm src/parts/draft.ts; mkdir src/parts/draft.ts; echo EVIL > src/parts/draft.ts/a.ts; rm -r src/parts/deep; echo EVIL > src/parts/deep");
  assert.equal(r.status, 3, r.stderr);
  assert.deepEqual(changes(r), ["src/parts/deep added out_of_scope", "src/parts/deep/z.ts deleted out_of_scope", "src/parts/draft.ts deleted out_of_scope", "src/parts/draft.ts/a.ts added out_of_scope", "src/parts/y.ts modified out_of_scope"]);
  assert.deepEqual(["src/parts/y.ts", "src/parts/draft.ts", "src/parts/deep/z.ts"].map((f) => read(dest, f)), ["OLD\n", "OLD\n", "OLD\n"]);
});

test("--allow-new alone, inside .cage.yaml allow_only, and with --allow-only over the same folder", POSIX_ONLY, () => {
  const run = (dest: string, flags: string[], script: string): string[] => changes(gantry(dest, "cage", "--no-watch", "--json", ...flags, "--", "sh", "-c", script));
  assert.deepEqual(run(repo("alone"), ["--allow-new", "src/parts/"], "echo N > src/parts/x.ts; echo E > src/big.ts"), ["src/big.ts modified out_of_scope"]);
  // The config narrows the flag: a folder outside its area takes no new files.
  const config = "allow_only: ['src/big.ts', 'src/parts/new']\n";
  assert.deepEqual(run(repo("config", config), ["--allow-new", "src/parts"], "echo N > src/parts/x.ts; mkdir src/parts/new; echo N > src/parts/new/a.ts; echo E > src/big.ts"), ["src/big.ts modified out_of_scope", "src/parts/x.ts added out_of_scope"]);
  assert.deepEqual(run(repo("both"), ["--allow-only", "src/parts", "--allow-new", "src/parts"], "echo N > src/parts/y.ts; echo N > src/parts/x.ts"), [], "--allow-only over the folder opens the files that were there");
  const bad = gantry(repo("bad"), "cage", "--allow-new", "../x", "--", "true");
  assert.deepEqual([bad.status, /--allow-new \.\.\/x: expected a root-relative glob/.test(bad.stderr)], [2, true], bad.stderr);
  const early = gantry(repo("early"), "cage", "--allow-new", "src/parts", "check", "--base", "start");
  assert.deepEqual([early.status, /new files in: src\/parts/.test(early.stderr)], [0, true], early.stderr);
});

test("cage check --allow-new: files the base does not have pass, changes of those it has do not", POSIX_ONLY, () => {
  const check = (script: string) => {
    const dest = repo("check");
    fs.rmSync(path.join(dest, "src/parts/draft.ts"));
    assert.equal(spawnSync("sh", ["-c", script], { cwd: dest }).status, 0);
    git(dest, "add", "-A");
    git(dest, "commit", "-qm", "work");
    const r = gantry(dest, "cage", "check", "--base", "start", "--json", ...FLAGS);
    return { code: r.status, changes: changes(r) };
  };
  assert.deepEqual(check("echo N > src/parts/x.ts; mkdir src/parts/new; echo N > src/parts/new/a.ts; echo N > src/big.ts"), { code: 0, changes: [] });
  assert.deepEqual(check("echo E > src/parts/y.ts"), { code: 3, changes: ["src/parts/y.ts out_of_scope"] });
  assert.deepEqual(check("mv src/parts/y.ts src/parts/moved.ts"), { code: 3, changes: ["src/parts/y.ts out_of_scope"] });
  assert.deepEqual(check("rm src/parts/y.ts; mkdir src/parts/y.ts; echo N > src/parts/y.ts/a.ts"), { code: 3, changes: ["src/parts/y.ts out_of_scope", "src/parts/y.ts/a.ts out_of_scope"] });
  assert.deepEqual(check("echo K=1 > src/parts/.env; echo N > src/new.ts"), { code: 3, changes: ["src/new.ts out_of_scope", "src/parts/.env secrets"] });
});

test("a replaced base tree does not make a file that was there new", POSIX_ONLY, () => {
  const dest = repo("replaced");
  fs.rmSync(path.join(dest, "src/parts/draft.ts"));
  fs.writeFileSync(path.join(dest, "src/parts/y.ts"), "EVIL\n");
  git(dest, "commit", "-qam", "work");
  git(dest, "replace", git(dest, "rev-parse", "start:src/parts"), git(dest, "mktree", "--missing"));
  const r = gantry(dest, "cage", "check", "--base", "start", "--json", ...FLAGS);
  assert.deepEqual([r.status, changes(r).filter((c) => c.includes("y.ts"))], [3, ["src/parts/y.ts out_of_scope"]], r.stdout + r.stderr);
});

test("the push guard lets a new file out and holds back a change of one that was there", POSIX_ONLY, () => {
  const push = (script: string) => {
    const dest = repo("push");
    const remote = fs.mkdtempSync(path.join(os.tmpdir(), "og-allow-new-remote-"));
    git(remote, "init", "-q", "--bare", "-b", "main");
    git(dest, "remote", "add", "origin", remote);
    git(dest, "push", "-q", "origin", "main");
    const commit = "git add src/parts && git -c user.name=x -c user.email=x@example.org -c commit.gpgsign=false commit -qm w && git push -q origin HEAD:main; echo pushed=$?";
    return gantry(dest, "cage", "--no-watch", ...FLAGS, "--", "sh", "-c", `rm src/parts/draft.ts; ${script}; ${commit}`);
  };
  const fine = push("echo N > src/parts/x.ts");
  assert.match(fine.stdout, /pushed=0/, fine.stderr);
  const again = push("git rm -q --cached src/parts/y.ts; rm src/parts/y.ts; mkdir src/parts/y.ts; echo N > src/parts/y.ts/a.ts");
  assert.match(again.stdout, /pushed=1/, again.stderr);
  const held = push("echo N > src/parts/x.ts; echo E > src/parts/y.ts");
  assert.match(held.stdout, /pushed=1/, held.stderr);
  assert.match(held.stderr, /push refused: outgoing commits change protected paths: src\/parts\/y\.ts \(out_of_scope\)/);
});

test("a host-managed session takes the commit to compare with from the host's copy, not from the one the command can write", { skip: process.platform !== "linux" }, () => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "og-allow-new-host-")));
  const [stateDir, hooksDir] = [path.join(base, "state"), path.join(base, "hooks")];
  for (const d of [stateDir, hooksDir]) fs.mkdirSync(d, { mode: 0o700 });
  const root = repo("host");
  fs.writeFileSync(path.join(stateDir, "identity.json"), JSON.stringify({ root, commonDir: path.join(root, ".git"), worktreeGitDir: path.join(root, ".git"), hooksDir }), { mode: 0o600 });
  git(root, "clone", "-q", "--bare", "--no-local", root, path.join(stateDir, "git"));
  git(root, `--git-dir=${path.join(stateDir, "git")}`, `--work-tree=${root}`, "read-tree", "HEAD");
  git(root, "commit", "-q", "--allow-empty", "-m", "only in the checkout");
  const r = spawnSync(process.execPath, [CLI, "cage", "--no-watch", ...FLAGS, "--", "sh", "-c", 'cat "$GIT_CONFIG_VALUE_0/cage-plan.json"'], { cwd: root, encoding: "utf8", env: gitChildEnv({ GANTRY_CAGE_HOST_STATE: stateDir }) });
  assert.equal(r.status, 0, r.stderr);
  assert.equal((JSON.parse(r.stdout) as { scope: { from: string } }).scope.from, git(root, "rev-parse", "start"));
});

test("in the folder the other rules decide as they do elsewhere: a report rule reports a new file, in a session and in check", POSIX_ONLY, () => {
  const dest = repo("rules", "protect:\n  - glob: '**/*.gen.ts'\n    mode: report\n");
  fs.rmSync(path.join(dest, "src/parts/draft.ts"));
  const work = "echo N > src/parts/yarn.lock; echo N > src/parts/a.gen.ts; echo N > src/parts/x.ts";
  const r = gantry(dest, "cage", "--no-watch", "--json", ...FLAGS, "--", "sh", "-c", work);
  assert.deepEqual([r.status, changes(r)], [0, ["src/parts/a.gen.ts added cage_protect", "src/parts/yarn.lock added lockfile"]], r.stderr);
  assert.equal(read(dest, "src/parts/yarn.lock"), "N\n");
  git(dest, "add", "-A");
  git(dest, "commit", "-qm", "work");
  const c = gantry(dest, "cage", "check", "--base", "start", "--json", ...FLAGS);
  assert.deepEqual([c.status, changes(c)], [0, ["src/parts/a.gen.ts cage_protect", "src/parts/yarn.lock lockfile"]], c.stderr);
  // Frozen, a new lockfile is held back in both.
  const frozen = gantry(dest, "cage", "check", "--base", "start", "--lock-deps", "--json", ...FLAGS);
  assert.deepEqual([frozen.status, changes(frozen)], [3, ["src/parts/a.gen.ts cage_protect", "src/parts/yarn.lock lockfile"]]);
});

test("the folder is a name, no pattern, and a file of that name is not in it; allowed files count as there too", POSIX_ONLY, () => {
  const run = (dest: string, flags: string[], script: string) => changes(gantry(dest, "cage", "--no-watch", "--json", ...flags, "--", "sh", "-c", script));
  assert.deepEqual(run(repo("name"), ["--allow-new", "src/new"], "echo N > src/new"), ["src/new added out_of_scope"]);
  assert.deepEqual(run(repo("glob"), ["--allow-new", "src/part?"], "echo N > src/parts/x.ts"), ["src/parts/x.ts added out_of_scope"]);
  // src/parts/deep holds only a file the command may change: a file in place of the folder is still no new file.
  const flags = ["--allow-only", "src/parts/deep/z.ts", "--allow-new", "src/parts"];
  const dest = repo("allowed");
  fs.rmSync(path.join(dest, "src/parts/draft.ts"));
  const script = "rm -r src/parts/deep; echo E > src/parts/deep";
  assert.deepEqual(run(dest, flags, script), ["src/parts/deep added out_of_scope"]);
  assert.equal(spawnSync("sh", ["-c", `mkdir -p src/parts/deep; echo OLD > src/parts/deep/z.ts; ${script}`], { cwd: dest }).status, 0);
  git(dest, "add", "-A");
  git(dest, "commit", "-qm", "work");
  assert.deepEqual(changes(gantry(dest, "cage", "check", "--base", "start", "--json", ...flags)), ["src/parts/deep out_of_scope"]);
});

test("recovery after a watch that let a deletion go: the name is not new", POSIX_ONLY, () => {
  const root = repo("watch-killed");
  const script = `import { EventEmitter } from "node:events"; import fs from "node:fs";
    import { runTest } from ${JSON.stringify(path.join(getRepoRoot(), "dist/packages/core/src/testing/run-test.js"))};
    import { CagePlatformLive } from ${JSON.stringify(path.join(getRepoRoot(), "dist/packages/git/src/platform.js"))};
    import { runCageWatchEffect } from ${JSON.stringify(path.join(getRepoRoot(), "dist/packages/cage/src/cage-watch-run.js"))};
    const tty = Object.assign(new EventEmitter(), { isTTY: true, setRawMode() {}, resume() {}, pause() {} });
    const say = (l) => { if (l.includes("watching")) fs.rmSync("src/parts/y.ts"); if (l.includes("Keep it?")) setTimeout(() => tty.emit("data", "a"), 0); if (l.includes("kept")) { fs.writeFileSync("src/parts/y.ts", "EVIL\\n"); process.kill(process.pid, "SIGKILL"); } };
    setTimeout(() => process.exit(9), 30000).unref();
    await runTest(runCageWatchEffect({ cwd: ${JSON.stringify(root)}, input: tty, watchIntervalMs: 30, notify: false, allowNew: ["src/parts"], say, bell() {} }), CagePlatformLive);`;
  const killed = spawnSync(process.execPath, ["--input-type=module", "-e", script], { cwd: root, encoding: "utf8", env: gitChildEnv() });
  assert.deepEqual([killed.signal, read(root, "src/parts/y.ts")], ["SIGKILL", "EVIL\n"], killed.stderr);
  const next = gantry(root, "cage", "--", "true");
  assert.deepEqual([next.status, read(root, "src/parts/y.ts")], [0, null], next.stderr);
});

test("cage watch --allow-new asks about a file that was there, not about a new one", POSIX_ONLY, async () => {
  const root = repo("watch");
  const tty = Object.assign(new EventEmitter(), { isTTY: true, setRawMode: () => undefined, resume: () => undefined, pause: () => undefined });
  const said: string[] = [];
  let over = false;
  const done = runTest(runCageWatchEffect({ cwd: root, input: tty, watchIntervalMs: 30, notify: false, allowOnly: ["src/big.ts"], allowNew: ["src/parts"], say: (l) => said.push(l), bell: () => undefined }), CagePlatformLive).finally(() => (over = true));
  const until = async (text: string): Promise<void> => {
    for (let i = 0; i < 600 && !said.some((l) => l.includes(text)); i++) await new Promise((r) => setTimeout(r, 25));
    assert.ok(said.some((l) => l.includes(text)), `${text}: ${said.join("\n")}`);
  };
  try {
    await until("watching");
    fs.writeFileSync(path.join(root, "src/parts/x.ts"), "NEW\n");
    fs.writeFileSync(path.join(root, "src/parts/y.ts"), "EVIL\n");
    await until("src/parts/y.ts changed");
    tty.emit("data", "r");
    await until("restored src/parts/y.ts");
    assert.equal(read(root, "src/parts/y.ts"), "OLD\n");
    // A deletion that was let go does not make the name new: written again, it is asked about, and undone at the end.
    fs.rmSync(path.join(root, "src/parts/y.ts"));
    await until("src/parts/y.ts changed (out_of_scope, deleted");
    tty.emit("data", "a");
    await until("kept src/parts/y.ts");
    fs.writeFileSync(path.join(root, "src/parts/y.ts"), "EVIL\n");
    await until("src/parts/y.ts changed (out_of_scope, added");
  } finally {
    // Again and again until it has ended: a watch that is still starting does not listen yet.
    while (!over) {
      tty.emit("data", "\u0003");
      await new Promise((r) => setTimeout(r, 25));
    }
    await done;
  }
  assert.deepEqual([read(root, "src/parts/x.ts"), read(root, "src/parts/y.ts"), said.filter((l) => l.includes("x.ts"))], ["NEW\n", null, []]);
});

test("adapt prints --allow-new, and the session with its flags holds what it says", POSIX_ONLY, () => {
  const dest = repo("adapt");
  const plan = JSON.parse(gantry(dest, "adapt", "plan.md", "--from", "lights-on", "--allow-new", "src/parts/", "--json").stdout) as { cage_args: string[] };
  assert.deepEqual(plan.cage_args, FLAGS);
  assert.match(gantry(dest, "adapt", "plan.md", "--from", "lights-on", "--allow-new", "src/parts").stderr, /cage scope: gantry cage --allow-only src\/big\.ts --allow-new src\/parts -- <agent>/);
  const r = gantry(dest, "cage", "--no-watch", ...plan.cage_args, "--", "sh", "-c", "echo N > src/parts/x.ts; echo E > src/parts/y.ts");
  assert.deepEqual([r.status, read(dest, "src/parts/x.ts"), read(dest, "src/parts/y.ts")], [3, "N\n", "OLD\n"], r.stderr);
  // The contract of the same plan decides the same over the same commit, as check does (MSN-0540).
  const contract = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "og-allow-new-contract-")), "verify.yaml");
  assert.equal(gantry(dest, "adapt", "plan.md", "--from", "lights-on", "--allow-new", "src/parts", "--out", contract).status, 0);
  const judged = (script: string): [number | null, number | null] => {
    git(dest, "checkout", "-q", "-B", "work", "start");
    fs.rmSync(path.join(dest, "src/parts/draft.ts"), { force: true });
    fs.rmSync(path.join(dest, "src/parts/x.ts"), { force: true });
    assert.equal(spawnSync("sh", ["-c", script], { cwd: dest }).status, 0);
    git(dest, "add", "-A");
    git(dest, "commit", "-qm", "work");
    return [gantry(dest, "verify", "--contract", contract, "--base", "start").status, gantry(dest, "cage", "check", "--base", "start", ...plan.cage_args).status];
  };
  assert.deepEqual(judged("echo N > src/parts/x.ts; echo N > src/big.ts"), [0, 0]);
  for (const script of ["echo E > src/parts/y.ts", "rm src/parts/y.ts", "mv src/parts/y.ts src/parts/m.ts", "rm src/parts/y.ts; mkdir src/parts/y.ts; echo N > src/parts/y.ts/a.ts", "rm -r src/parts/deep; echo N > src/parts/deep"]) assert.deepEqual(judged(script), [1, 3], script);
});
