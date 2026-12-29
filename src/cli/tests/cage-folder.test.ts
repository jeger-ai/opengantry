// MSN-0536: a folder in place of a protected file. The cage clears it only when it has judged all that was in it.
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

function repo(prefix: string, files: Record<string, string>): string {
  const dest = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  spawnSync("git", ["init", "-q"], { cwd: dest, env: gitChildEnv() });
  for (const [rel, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dest, rel)), { recursive: true });
    fs.writeFileSync(path.join(dest, rel), body);
  }
  return dest;
}
const read = (dest: string, rel: string): string => fs.readFileSync(path.join(dest, rel), "utf8");
const cage = (dest: string, args: string[], extra: NodeJS.ProcessEnv = {}) =>
  spawnSync(process.execPath, [CLI, "cage", "--no-watch", ...args], { cwd: dest, encoding: "utf8", env: gitChildEnv(extra) });
const live = (dest: string, args: string[], extra: NodeJS.ProcessEnv = {}) =>
  spawnSync(process.execPath, [CLI, "cage", ...args], { cwd: dest, encoding: "utf8", env: gitChildEnv(extra), timeout: 120_000 });

/** A session cage killed with SIGKILL while its command runs; its journal is left behind. */
async function killedSession(dest: string, ...flags: string[]): Promise<string> {
  const dir = await runTest(resolveCageJournalDirEffect(dest), PlatformLive);
  const child = spawn(process.execPath, [CLI, "cage", "--no-watch", ...flags, "--", process.execPath, "-e", "require('fs').writeFileSync('started',''); setInterval(() => {}, 1000)"], { cwd: dest, env: gitChildEnv(), stdio: "ignore" });
  const gone = new Promise((resolve) => child.once("exit", resolve));
  for (let i = 0; i < 400 && !(fs.existsSync(path.join(dest, "started")) && read(dir, "pids.json").includes('"pid"')); i++) await new Promise((r) => setTimeout(r, 50));
  assert.ok(fs.existsSync(path.join(dest, "started")), "the session's command runs");
  child.kill("SIGKILL");
  await gone;
  return dir;
}

test("a folder in place of a protected file goes, and the file comes back; the next session starts (MSN-0536)", POSIX_ONLY, async () => {
  // Each file and what lies in the folder that takes its place: nothing, one file, folders in folders.
  const deep = (at: string): string => `mkdir -p ${at}/a/b ${at}/empty; echo NEW > ${at}/a/b/c; echo NEW > ${at}/a/d`;
  const cases: [config: string, inside: Record<string, string>][] = [
    ["protect:\n  - glob: 'one/**'\n", { ".env": ":", ".cage.yaml": ":", "one/f": ":", "one/g": "echo NEW > one/g/child", "one/h": deep("one/h") }],
    ["allow_only: ['lib/**']\n", { "src/a": ":", "src/b": "echo NEW > src/b/child", "src/c": deep("src/c") }],
  ];
  for (const [config, inside] of cases) {
    const files = Object.keys(inside);
    const start = { ...Object.fromEntries(files.map((f) => [f, "OLD\n"])), ".cage.yaml": config };
    const change = files.map((f) => `rm '${f}'; mkdir '${f}'; ${inside[f]!}`).join("; ");
    const same = (dest: string, said: string): void => files.forEach((f) => assert.ok(fs.statSync(path.join(dest, f)).isFile() && read(dest, f) === start[f as keyof typeof start], `${f}: ${said}`));
    const dest = repo("og-folder-", start);
    const atExit = cage(dest, ["--", "sh", "-c", change]);
    assert.deepEqual([atExit.status, /revert_failed/.test(atExit.stderr)], [3, false], atExit.stderr);
    same(dest, atExit.stderr);
    // While the command runs: it waits until every file is back.
    const wait = files.map((f) => `for i in $(seq 200); do [ -f '${f}' ] && break; sleep 0.1; done`).join("; ");
    const during = live(dest, ["--json", "--", "sh", "-c", `${change}; ${wait}`], { CI: "" });
    assert.match(during.stdout, /^\{[^]*\}\s*$/, `no report on stdout: ${during.stdout}\n${during.stderr}`);
    const report = JSON.parse(during.stdout) as { watch: { live_restores: number }; changes: { outcome: string }[] };
    assert.deepEqual([during.status, report.watch.live_restores >= files.length, report.changes.some((c) => c.outcome === "revert_failed")], [3, true, false], during.stdout + during.stderr);
    same(dest, during.stderr);
    // The same after kill -9: recovery at the next start.
    await killedSession(dest);
    fs.rmSync(path.join(dest, "started"));
    const more = inside[".cage.yaml"] ? "; echo MINE > .cage.yaml/x" : "";
    assert.equal(spawnSync("sh", ["-c", change + more], { cwd: dest }).status, 0);
    const next = cage(dest, ["--", "true"]);
    assert.equal(next.status, 0, next.stderr);
    same(dest, next.stderr);
    if (more) assert.equal(fs.readFileSync(path.join(/is kept in ([^;]*);/.exec(next.stderr)![1]!, ".cage.yaml/x"), "utf8"), "MINE\n");
  }
});

test("a folder in place of a protected file stays when something is in it that the cage does not judge (MSN-0536)", POSIX_ONLY, () => {
  const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), "og-folder-elsewhere-"));
  fs.mkdirSync(path.join(elsewhere, "empty"));
  for (const inside of ["echo mine > src/a/x.log", `ln -s '${elsewhere}' src/a/x.log`]) {
    const dest = repo("og-folder-ignored-", { ".cage.yaml": "allow_only: ['lib/**']\n", ".gitignore": "*.log\n", "src/a": "OLD\n" });
    const r = cage(dest, ["--", "sh", "-c", `rm src/a; mkdir -p src/a/empty; echo NEW > src/a/new; ${inside}`]);
    assert.deepEqual([r.status, fs.readdirSync(path.join(dest, "src/a")).sort()], [3, ["empty", "x.log"]], r.stderr);
    assert.match(r.stderr, /in the way of src\/a: move them away, then start the cage again/);
    assert.match(r.stderr, /revert_failed +deleted +src\/a \(out_of_scope\) ENOTEMPTY/);
    const again = cage(dest, ["--", "true"]);
    assert.deepEqual([again.status, /Fix: files or folders the cage does not judge are in the way of src\/a/.test(again.stdout)], [2, true], again.stderr);
    // What the message says works.
    fs.renameSync(path.join(dest, "src/a"), path.join(elsewhere, `moved-${path.basename(dest)}`));
    assert.deepEqual([cage(dest, ["--", "true"]).status, read(dest, "src/a")], [0, "OLD\n"]);
  }
  assert.ok(fs.existsSync(path.join(elsewhere, "empty")), "a link is not followed");
});

test("a folder that a link leads to stays; a restore that works in the second pass is no failure (MSN-0536 review)", POSIX_ONLY, async () => {
  const linked = repo("og-folder-link-", { "src/.env": "OLD\n" });
  fs.mkdirSync(path.join(linked, "other/.env/empty"), { recursive: true });
  const r = cage(linked, ["--", "sh", "-c", "mv src away; ln -s other src"]);
  assert.deepEqual([r.status, fs.existsSync(path.join(linked, "other/.env/empty"))], [3, true], r.stderr);
  assert.match(r.stderr, /revert_failed +deleted +src\/\.env \(secrets\) ELOOP/);

  // The restored .gitignore shows the file that kept the folder in place.
  const change = "echo new >> .gitignore; rm a; mkdir a; echo NEW > a/new";
  for (const killed of [false, true]) {
    const dest = repo("og-folder-pass-", { ".cage.yaml": "allow_only: ['lib/**']\n", ".gitignore": "*.log\n", a: "OLD\n" });
    if (killed) {
      await killedSession(dest);
      spawnSync("sh", ["-c", change], { cwd: dest });
    }
    const ran = cage(dest, ["--", "sh", "-c", killed ? ":" : change]);
    assert.deepEqual([ran.status, read(dest, "a"), /ENOTEMPTY|the last check failed/.test(ran.stderr)], [killed ? 0 : 3, "OLD\n", false], ran.stderr);
    assert.equal(cage(dest, ["--", "true"]).status, 0);
  }
});

/** A `cage watch` over `one/**` at a terminal the test types into; it is stopped and waited for, also when an assertion fails. */
async function watching(root: string, work: (w: { said: string[]; until: (text: string) => Promise<void>; press: (key: string) => void }) => Promise<void>): Promise<string[]> {
  const tty = Object.assign(new EventEmitter(), { isTTY: true, setRawMode: () => undefined, resume: () => undefined, pause: () => undefined });
  const said: string[] = [];
  let over = false;
  const done = runTest(runCageWatchEffect({ cwd: root, input: tty, watchIntervalMs: 30, notify: false, say: (l) => said.push(l), bell: () => undefined }), CagePlatformLive).finally(() => (over = true));
  const until = async (text: string): Promise<void> => {
    for (let i = 0; i < 400 && !said.some((l) => l.includes(text)); i++) await new Promise((r) => setTimeout(r, 25));
    assert.ok(said.some((l) => l.includes(text)), `${text}: ${said.join("\n")}`);
  };
  try {
    await until("watching");
    await work({ said, until, press: (key) => void tty.emit("data", key) });
  } finally {
    // Again and again until it has ended: a watch that is still starting does not listen yet.
    while (!over) {
      tty.emit("data", "\u0003");
      await new Promise((r) => setTimeout(r, 25));
    }
    await done;
  }
  return said;
}
/** Put `rel` where `one/**` was, in one step, so the watch sees one change and not its parts. */
function swap(root: string, rel: string): void {
  fs.mkdirSync(path.join(root, "new", path.relative("one", path.dirname(rel))), { recursive: true });
  fs.writeFileSync(path.join(root, "new", path.relative("one", rel)), "NEW\n");
  fs.renameSync(path.join(root, "one"), path.join(root, "old"));
  fs.renameSync(path.join(root, "new"), path.join(root, "one"));
}
const PROTECT_ONE = { ".cage.yaml": "protect:\n  - glob: 'one/**'\n" };

test("cage watch: a folder in place of a protected file is undone by the answers, and at the end (MSN-0536)", POSIX_ONLY, async () => {
  const root = repo("og-folder-watch-", { ...PROTECT_ONE, "one/f": "OLD\n" });
  const said = await watching(root, async ({ until, press }) => {
    swap(root, "one/f/child");
    // What lies in the folder is asked first, so both answers work.
    await until("one/f/child changed");
    press("r");
    await until("one/f changed");
    press("r");
    await until("restored one/f (rejected)");
    assert.equal(read(root, "one/f"), "OLD\n");
    fs.rmSync(path.join(root, "one/f"));
    fs.mkdirSync(path.join(root, "one/f/deep"), { recursive: true });
  });
  assert.deepEqual([read(root, "one/f"), said.filter((l) => l.includes("could not restore"))], ["OLD\n", []]);
});

test("cage watch: keeping a file below the name of a protected one, or the reverse, leaves a state that can be restored (MSN-0536 review)", POSIX_ONLY, async () => {
  for (const [before, after] of [["one/f", "one/f/child"], ["one/f/child", "one/f"]] as const) {
    const root = repo("og-folder-keep-", { ...PROTECT_ONE, [before]: "OLD\n" });
    const said = await watching(root, async ({ until, press }) => {
      swap(root, after);
      await until(`${after} changed`);
      press("a");
      await until(`kept ${after}; with it goes ${before}`);
    });
    assert.deepEqual([read(root, after), said.filter((l) => l.includes("could not restore"))], ["NEW\n", []]);
    assert.equal(fs.existsSync(await runTest(resolveCageJournalDirEffect(root), PlatformLive)), false, "no journal that blocks the next session");
    assert.equal(cage(root, ["--", "true"]).status, 0);
  }
});

test("cage watch: a change that could not be saved as kept is not kept (MSN-0536 review)", { skip: process.platform === "win32" || process.getuid?.() === 0 }, async () => {
  const root = repo("og-folder-unsaved-", { ...PROTECT_ONE, "one/f": "OLD\n" });
  const journal = await runTest(resolveCageJournalDirEffect(root), PlatformLive);
  const said = await watching(root, async ({ until, press }) => {
    swap(root, "one/f/child");
    await until("one/f/child changed");
    fs.chmodSync(journal, 0o500);
    press("a");
    await until("EACCES");
    fs.chmodSync(journal, 0o700);
  });
  assert.deepEqual([read(root, "one/f"), said.filter((l) => l.includes("kept one/f"))], ["OLD\n", []], said.join("\n"));
});

test("a file that became a folder in HEAD, or the reverse: the notice names what its checkout removes, and prints no rm for it (MSN-0536)", POSIX_ONLY, () => {
  const git = (dest: string, ...args: string[]): string => {
    const r = spawnSync("git", ["-c", "user.name=x", "-c", "user.email=x@example.org", "-c", "commit.gpgsign=false", ...args], { cwd: dest, env: gitChildEnv(), encoding: "utf8" });
    assert.equal(r.status, 0, `git ${args.join(" ")}: ${r.stderr}`);
    return r.stdout.trim();
  };
  const twelve = Array.from({ length: 12 }, (_, i) => `one/f/${String(i).padStart(2, "0")}`);
  for (const [before, after] of [["one/f", "one/f/child"], ["one/f/child", "one/f"], ["one/f/00", "one/f"]] as const) {
    const many = before === "one/f/00";
    const dest = repo("og-head-folder-", { ".cage.yaml": "protect:\n  - glob: 'one/**'\n", ...(many ? Object.fromEntries(twelve.map((f) => [f, "OLD\n"])) : { [before]: "OLD\n", "one/gone": "a\n" }) });
    git(dest, "add", "-A");
    git(dest, "commit", "-qm", "one");
    git(dest, "checkout", "-q", "-b", "team");
    git(dest, "rm", "-rq", "one");
    fs.mkdirSync(path.dirname(path.join(dest, after)), { recursive: true });
    fs.writeFileSync(path.join(dest, after), "NEW\n");
    git(dest, "add", "-A");
    git(dest, "commit", "-qm", "team");
    git(dest, "checkout", "-q", "-");
    const said = cage(dest, ["--", "git", "merge", "-q", "--ff-only", "team"]).stderr;
    assert.equal(read(dest, before), "OLD\n", said);
    if (many) {
      assert.match(said, /cage: the checkout removes what they replace: {2}'one\/f\/00' .*'one\/f\/09' and 2 more\n/);
      assert.doesNotMatch(said, /rm --|leave out/);
      continue;
    }
    assert.ok(said.includes(`cage: the checkout removes what they replace:  '${before}'\n`), said);
    assert.ok(said.includes(`rm -- '${path.join(dest, "one/gone")}'\n`), said);
    const take = `${/git -C .* checkout HEAD -- .*/.exec(said)![0]} && ${/rm -- .*/.exec(said)![0]}`;
    assert.equal(spawnSync("sh", ["-c", take], { cwd: dest, env: gitChildEnv() }).status, 0, take);
    assert.deepEqual([read(dest, after), git(dest, "status", "--porcelain")], ["NEW\n", ""]);
  }
});
