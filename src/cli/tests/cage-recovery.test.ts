/**
 * MSN-0500 (review before 5.0.0): the cage never deletes or overwrites a file of the user's. It removes a file only when
 * it knows the file is new, a session that never started leaves nothing behind, and a journal cannot name any path it likes.
 */
import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import { spawn, spawnSync } from "node:child_process";
import { runTest } from "#core/testing/run-test.js";
import { CagePlatformLive, PlatformLive } from "#git/platform.js";
import { gitChildEnv } from "#git/git-env.js";
import { recoverCageJournalEffect, resolveCageJournalDirEffect, writeCageJournalEffect } from "#cage/cage-journal.js";
import { startCageWatch } from "#cage/cage-watch.js";
import { runCageWatchEffect } from "#cage/cage-watch-run.js";
import { findPushViolationsEffect } from "#cage/cage-push-guard.js";
import { buildCagePlanEffect } from "#cage/cage-rules.js";
import { resolveCageChangesEffect } from "#cage/cage-revert.js";
import { cageScopeIndex } from "#cage/cage-scope.js";
import { diffCageSnapshotsEffect, takeCageSnapshotEffect } from "#cage/cage-snapshot.js";
import { FsFailed, FsService } from "#git/services.js";
import { Effect } from "effect";
import { judgeSecretPath } from "#core/secret-paths.js";
import { getRepoRoot } from "./test-git.js";

const CLI = path.join(getRepoRoot(), "dist", "cli", "index.js");
const POSIX_ONLY = { skip: process.platform === "win32" };
const NOT_ROOT = { skip: process.platform === "win32" || process.getuid?.() === 0 };
const SNAP = { keepBytes: true, maxFileBytes: 5 * 1024 * 1024, maxTotalBytes: 64 * 1024 * 1024 };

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

/** Rewrite the journal's manifest and its hash, as another version (or an attacker who may write there) would. */
function rewrite(dir: string, change: (m: Record<string, unknown>) => void): void {
  const file = path.join(dir, "journal.json");
  const m = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
  change(m);
  const body = JSON.stringify(m);
  fs.writeFileSync(file, body);
  fs.writeFileSync(path.join(dir, "journal.sha256"), `${crypto.createHash("sha256").update(body).digest("hex")}\n`);
}

test("recovery: files a 4.x session never covered survive the first run of 5, and what it covered is restored", POSIX_ONLY, async () => {
  const dest = repo("og-recover-4x-", { ".github/workflows/ci.yml": "on: push\n", "pyproject.toml": "a = 1\n", "web/vitest.config.ts": "export {}\n" });
  const dir = await killedSession(dest);
  // 4.x knew no runner_config rule and recorded neither its rules nor its targets.
  rewrite(dir, (m) => {
    delete m.law;
    delete m.targets;
    delete m.unreadable;
    m.entries = (m.entries as { rule: string }[]).filter((e) => e.rule !== "runner_config");
  });
  fs.writeFileSync(path.join(dest, "pyproject.toml"), "a = 1\nb = 2 # uncommitted\n");
  fs.writeFileSync(path.join(dest, ".github/workflows/ci.yml"), "on: evil\n");
  const r = cage(dest, ["--", process.execPath, "-e", ""]);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(read(dest, "pyproject.toml"), "a = 1\nb = 2 # uncommitted\n");
  assert.equal(read(dest, "web/vitest.config.ts"), "export {}\n");
  assert.equal(read(dest, ".github/workflows/ci.yml"), "on: push\n", "a covered change is still undone");
});

test("recovery: a hooks path set after the kill keeps its files; a workflow added under the recorded rules goes", POSIX_ONLY, async () => {
  const dest = repo("og-recover-husky-", { ".github/workflows/ci.yml": "on: push\n" });
  const dir = await killedSession(dest);
  fs.mkdirSync(path.join(dest, ".husky"));
  fs.writeFileSync(path.join(dest, ".husky", "pre-commit"), "npm test\n");
  fs.writeFileSync(path.join(dest, ".github/workflows/new.yml"), "on: push\n");
  spawnSync("git", ["config", "core.hooksPath", ".husky"], { cwd: dest, env: gitChildEnv() });
  // .git/config is covered, so recovery puts it back; read the new hooks path into today's plan first, as a changed baseline would.
  rewrite(dir, (m) => void (m.entries = (m.entries as { rel: string }[]).map((e) => (e.rel === ".git/config" ? null : e)).filter(Boolean)));
  rewrite(dir, (m) => void (m.unreadable = [path.join(dest, ".git", "config")]));
  const recovery = await runTest(recoverCageJournalEffect(dest, dir, SNAP), PlatformLive);
  const outcome = Object.fromEntries(recovery!.restored.map((c) => [c.rel, c.outcome]));
  assert.equal(outcome[".github/workflows/new.yml"], "removed");
  assert.equal(outcome[".husky/pre-commit"], "kept");
  assert.equal(read(dest, ".husky/pre-commit"), "npm test\n");
});

test("session: a protected file or folder that could not be read at the start is reported, never removed", NOT_ROOT, () => {
  const dest = repo("og-unreadable-", { ".env": "TOKEN=mine\n", "conf/.env.local": "TOKEN=too\n" });
  fs.chmodSync(path.join(dest, ".env"), 0o000);
  fs.chmodSync(path.join(dest, "conf"), 0o000);
  const r = cage(dest, ["--json", "--", "sh", "-c", "chmod 600 .env; chmod 755 conf"]);
  assert.equal(read(dest, ".env"), "TOKEN=mine\n");
  assert.equal(read(dest, "conf/.env.local"), "TOKEN=too\n");
  const report = JSON.parse(r.stdout) as { changes: { path: string; outcome: string }[] };
  assert.deepEqual(report.changes.map((c) => [c.path, c.outcome]), [[".env", "kept"], ["conf/.env.local", "kept"]]);
  const control = cage(dest, ["--json", "--", "sh", "-c", "echo x > conf/.env.new"]);
  assert.deepEqual((JSON.parse(control.stdout) as typeof report).changes.map((c) => [c.path, c.outcome]), [["conf/.env.new", "removed"]], "a file that is new is still removed");
});

test("session: one that fails before its command runs leaves no journal, so later edits stay", POSIX_ONLY, async () => {
  const dest = repo("og-nostart-", { ".env": "TOKEN=old\n" });
  const failed = cage(dest, ["--", "sh", "-c", "touch ran"], { TMPDIR: path.join(dest, "no-such-dir") });
  assert.notEqual(failed.status, 0);
  assert.equal(fs.existsSync(path.join(dest, "ran")), false);
  assert.equal(fs.existsSync(await runTest(resolveCageJournalDirEffect(dest), PlatformLive)), false, "no journal");
  fs.writeFileSync(path.join(dest, ".env"), "TOKEN=later\n");
  assert.equal(cage(dest, ["--", process.execPath, "-e", ""]).status, 0);
  assert.equal(read(dest, ".env"), "TOKEN=later\n");
});

test("recovery: a forged journal writes nowhere outside the root, and another user's journal is not read", POSIX_ONLY, async (t) => {
  const dest = repo("og-forged-", { ".env": "TOKEN=x\n" });
  const victim = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "og-victim-")), "bashrc");
  fs.writeFileSync(victim, "mine\n");
  const dir = await killedSession(dest);
  const intact = fs.readFileSync(path.join(dir, "journal.json"), "utf8");
  const refused = { gxtCode: "GXT_CAGE_JOURNAL_CORRUPT" };
  for (const forge of [{ abs: victim }, { abs: victim, rel: path.relative(dest, victim) }]) {
    rewrite(dir, (m) => void Object.assign(m, JSON.parse(intact)));
    rewrite(dir, (m) => void Object.assign((m.entries as { rel: string }[]).find((e) => e.rel === ".env")!, forge));
    await assert.rejects(runTest(recoverCageJournalEffect(dest, dir, SNAP), PlatformLive), refused);
    assert.equal(fs.readFileSync(victim, "utf8"), "mine\n");
  }
  rewrite(dir, (m) => void Object.assign(m, JSON.parse(intact)));
  const uid = process.getuid!();
  const mocked = t.mock.method(process as { getuid: () => number }, "getuid", () => uid + 1);
  await assert.rejects(runTest(recoverCageJournalEffect(dest, dir, SNAP), PlatformLive), refused);
  mocked.mock.restore();
  assert.ok(await runTest(recoverCageJournalEffect(dest, dir, SNAP), PlatformLive), "the untouched journal recovers");
});

test("watch: a session log that cannot be written stops neither the restores, nor the count, nor the halt", { ...POSIX_ONLY, timeout: 30_000 }, async (t) => {
  const names = Array.from({ length: 12 }, (_, i) => `.env.${String(i)}`);
  const dest = repo("og-logfull-", Object.fromEntries(names.map((n) => [n, "old\n"])));
  const stderr = t.mock.method(process.stderr, "write", () => true);
  const halts: string[] = [];
  const summary = await runTest(
    Effect.scoped(
      Effect.gen(function* () {
        const plan = yield* buildCagePlanEffect(dest);
        const baseline = yield* takeCageSnapshotEffect(plan, SNAP);
        const log = { path: "/dev/full", append: () => Effect.fail(new FsFailed({ path: "/dev/full", message: "ENOSPC: no space left on device" })) };
        const watcher = yield* startCageWatch({ plan, baseline, snapshotOptions: SNAP, intervalMs: 20, log, contestLimit: 1, onHalt: (h) => void halts.push(h.path), bell: () => {} });
        for (const n of names) fs.writeFileSync(path.join(dest, n), "evil\n");
        while (names.some((n) => read(dest, n) !== "old\n")) yield* Effect.promise(() => new Promise((r) => setTimeout(r, 10)));
        fs.writeFileSync(path.join(dest, names[0]!), "again\n");
        while (halts.length === 0) yield* Effect.promise(() => new Promise((r) => setTimeout(r, 10)));
        return yield* watcher.stop;
      }),
    ),
    CagePlatformLive,
  );
  assert.equal(summary.restored.size, 12, "every restored file is counted");
  assert.deepEqual(halts, [names[0]]);
  assert.ok(stderr.mock.calls.some((c) => String(c.arguments[0]).includes("cannot write the session log (ENOSPC")), "stderr says so");
});

/** The copies recovery made, as `rel: content`. */
function keptCopies(dir: string): Record<string, string> {
  const root = `${dir}-kept`;
  if (!fs.existsSync(root)) return {};
  const files = fs.readdirSync(root, { recursive: true, encoding: "utf8" }).filter((f) => fs.statSync(path.join(root, f)).isFile());
  return Object.fromEntries(files.map((f) => [f.split(path.sep).slice(1).join("/"), read(root, f)]));
}

test("recovery keeps a copy of everything it replaces or removes, and says where (MSN-0509)", POSIX_ONLY, async () => {
  const dest = repo("og-recover-kept-", { ".gitignore": ".env\n", ".env": "K=1\n", ".github/workflows/ci.yml": "on: push\n", ".cage.yaml": "allow_only: ['**']\n" });
  const dir = await killedSession(dest);
  // Days later, the user's own work.
  fs.writeFileSync(path.join(dest, ".env"), "K=rotated\n");
  fs.writeFileSync(path.join(dest, ".github/workflows/new.yml"), "on: mine\n");
  fs.writeFileSync(path.join(dest, ".cage.yaml"), "allow_only: ['src/**']\n");
  const r = cage(dest, ["--json", "--", process.execPath, "-e", ""]);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(read(dest, ".env"), "K=1\n", "the interrupted session is still undone");
  assert.deepEqual(keptCopies(dir), { ".env": "K=rotated\n", ".github/workflows/new.yml": "on: mine\n", ".cage.yaml": "allow_only: ['src/**']\n" });
  const { recovery } = JSON.parse(r.stdout) as { recovery: { kept_in: string } };
  assert.ok(recovery.kept_in.startsWith(`${dir}-kept/`) && r.stderr.includes(recovery.kept_in), r.stderr);
  assert.equal(fs.statSync(path.join(recovery.kept_in, ".env")).mode & 0o077, 0, "only its owner may read it");
});

test("recovery replaces nothing it could not copy: an unreadable file stays, the rest is restored (MSN-0509)", NOT_ROOT, async () => {
  const dest = repo("og-recover-noread-", { ".gitignore": ".env\n", ".env": "K=1\n", ".github/workflows/ci.yml": "on: push\n" });
  const dir = await killedSession(dest);
  fs.writeFileSync(path.join(dest, ".env"), "K=rotated\n");
  fs.chmodSync(path.join(dest, ".env"), 0);
  fs.writeFileSync(path.join(dest, ".github/workflows/ci.yml"), "on: mine\n");
  const r = cage(dest, ["--", process.execPath, "-e", ""]);
  assert.equal(r.status, 2, r.stderr);
  assert.match(r.stderr, /what it replaced so far is kept in .*gantry-cage-journal-kept[^]*\.env: EACCES/);
  assert.equal(read(dest, ".github/workflows/ci.yml"), "on: push\n");
  fs.chmodSync(path.join(dest, ".env"), 0o600);
  assert.equal(read(dest, ".env"), "K=rotated\n");
  assert.equal(cage(dest, ["--", process.execPath, "-e", ""]).status, 0, "readable again: the next run finishes");
  assert.equal(read(dest, ".env"), "K=1\n");
  assert.equal(keptCopies(dir)[".env"], "K=rotated\n");
});

test("recovery keeps a link as a link and never reads what it points to (MSN-0509)", POSIX_ONLY, async () => {
  const dest = repo("og-recover-links-", { ".gitignore": ".env\n", ".env": "K=1\n", ".cage.yaml": "allow_only: ['**']\n", "conf/a": "a\n", "my.env": "K=mine\n" });
  const dir = await killedSession(dest);
  for (const [name, to] of [[".env", "my.env"], [".cage.yaml", "conf"]] as const) {
    fs.rmSync(path.join(dest, name));
    fs.symlinkSync(to, path.join(dest, name));
  }
  const r = cage(dest, ["--json", "--", process.execPath, "-e", ""]);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual([read(dest, ".env"), read(dest, ".cage.yaml"), read(dest, "my.env")], ["K=1\n", "allow_only: ['**']\n", "K=mine\n"]);
  const { recovery } = JSON.parse(r.stdout) as { recovery: { kept_in: string } };
  assert.ok(recovery.kept_in.startsWith(`${dir}-kept/`));
  assert.deepEqual([".env", ".cage.yaml"].map((f) => fs.readlinkSync(path.join(recovery.kept_in, f))), ["my.env", "conf"]);
});

test("recovery refuses a kept folder that is a link, before it changes anything (MSN-0509)", POSIX_ONLY, async () => {
  const dest = repo("og-recover-redirect-", { ".github/workflows/ci.yml": "on: push\n" });
  const dir = await killedSession(dest);
  fs.writeFileSync(path.join(dest, ".github/workflows/ci.yml"), "on: mine\n");
  const open = fs.mkdtempSync(path.join(os.tmpdir(), "og-redirected-"));
  fs.symlinkSync(open, `${dir}-kept`);
  const r = cage(dest, ["--", process.execPath, "-e", ""]);
  assert.deepEqual([r.status, /gantry-cage-journal-kept is not a folder of yours/.test(r.stderr)], [2, true], r.stderr);
  assert.deepEqual([read(dest, ".github/workflows/ci.yml"), fs.readdirSync(open)], ["on: mine\n", []]);
});

test("outside git: the kept copies are on the secret list, and a deleted root is restored (MSN-0509)", POSIX_ONLY, async () => {
  const dest = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "og-nogit-")));
  fs.writeFileSync(path.join(dest, ".env"), "K=1\n");
  await killedSession(dest);
  fs.writeFileSync(path.join(dest, ".env"), "K=rotated\n");
  const r = cage(dest, ["--json", "--", process.execPath, "-e", ""]);
  assert.equal(r.status, 0, r.stderr);
  const { recovery } = JSON.parse(r.stdout) as { recovery: { kept_in: string } };
  assert.equal(read(recovery.kept_in, ".env"), "K=rotated\n");
  assert.ok(judgeSecretPath(path.join(recovery.kept_in, "credentials.json"), os.homedir()), recovery.kept_in);

  const gone = cage(dest, ["--json", "--", "sh", "-c", `rm -rf '${dest}'`]);
  assert.equal(gone.status, 3, gone.stderr);
  assert.equal(read(dest, ".env"), "K=1\n");
});

test("recovery of a session that only reported restores nothing and clears the journal (MSN-0509)", POSIX_ONLY, async () => {
  const dest = repo("og-recover-report-", { ".github/workflows/ci.yml": "on: push\n" });
  const dir = await killedSession(dest, "--report-only");
  fs.writeFileSync(path.join(dest, ".github/workflows/ci.yml"), "on: mine\n");
  fs.writeFileSync(path.join(dest, ".github/workflows/new.yml"), "on: new\n");
  const r = cage(dest, ["--", process.execPath, "-e", ""]);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual([read(dest, ".github/workflows/ci.yml"), read(dest, ".github/workflows/new.yml")], ["on: mine\n", "on: new\n"]);
  assert.equal(fs.existsSync(dir), false);
});

test("a restore never follows a link out of the repository; a link inside it is followed as before (MSN-0509)", POSIX_ONLY, () => {
  const other = repo("og-link-other-", { ".github/workflows/ci.yml": "on: theirs\n", ".github/workflows/deploy.yml": "on: theirs\n" });
  const dest = repo("og-link-", { ".github/workflows/ci.yml": "on: push\n" });
  const swap = (to: string) => ["--", "sh", "-c", `rm -rf .github && ln -s '${to}' .github`];
  const r = cage(dest, ["--json", ...swap(path.join(other, ".github"))]);
  assert.equal(r.status, 3, r.stderr);
  assert.deepEqual(fs.readdirSync(path.join(other, ".github/workflows")).sort(), ["ci.yml", "deploy.yml"]);
  assert.equal(read(other, ".github/workflows/ci.yml"), "on: theirs\n");
  const { changes } = JSON.parse(r.stdout) as { changes: { outcome: string; error_code: string | null }[] };
  assert.ok(changes.length > 0 && changes.every((c) => c.outcome === "revert_failed" && c.error_code === "ELOOP"), r.stdout);

  const inside = repo("og-link-in-", { ".github/workflows/ci.yml": "on: push\n", "elsewhere/workflows/ci.yml": "on: inside\n" });
  assert.equal(cage(inside, swap("elsewhere")).status, 3);
  assert.equal(read(inside, ".github/workflows/ci.yml"), "on: push\n");
});

test("of cages started at the same moment one runs, and its journal stays until it ends (MSN-0518)", POSIX_ONLY, async () => {
  const dest = repo("og-cage-together-", { ".env": "K=1\n" });
  const dir = await runTest(resolveCageJournalDirEffect(dest), PlatformLive);
  const waitForGo = "const fs = require('fs'); fs.appendFileSync('started', 'x'); const t = setInterval(() => { if (fs.existsSync('go')) clearInterval(t); }, 25)";
  let left = 5;
  const runs = Array.from({ length: left }, () => {
    const child = spawn(process.execPath, [CLI, "cage", "--no-watch", "--", process.execPath, "-e", waitForGo], { cwd: dest, env: gitChildEnv(), stdio: ["ignore", "ignore", "pipe"] });
    let err = "";
    child.stderr.on("data", (d) => void (err += String(d)));
    return new Promise<{ code: number | null; err: string }>((resolve) => child.once("close", (code) => (left--, resolve({ code, err }))));
  });
  for (let i = 0; i < 400 && (left > 1 || !fs.existsSync(path.join(dest, "started"))); i++) await new Promise((r) => setTimeout(r, 50));
  const kept = [left, fs.existsSync(path.join(dir, "journal.json"))];
  fs.writeFileSync(path.join(dest, "go"), "");
  const done = await Promise.all(runs);
  assert.deepEqual(kept, [1, true], done.map((d) => d.err).join("\n"));
  assert.deepEqual(done.map((d) => d.code).sort(), [0, 2, 2, 2, 2]);
  for (const d of done.filter((x) => x.code === 2)) assert.match(d.err, /another cage session/);
  assert.equal(read(dest, "started"), "x");
  assert.deepEqual(fs.readdirSync(path.dirname(dir)).filter((f) => f.startsWith("gantry-cage")), []);

  // A lock that names no process, or one that runs, is left for the person.
  for (const text of ["", `${JSON.stringify({ token: "t-1", pid: process.pid })}\n`, `${JSON.stringify({ token: "../t", pid: 1 << 30 })}\n`, `${JSON.stringify({ token: { toString: 1 }, pid: 1 << 30 })}\n`]) {
    fs.writeFileSync(`${dir}.lock`, text);
    const locked = cage(dest, ["--", process.execPath, "-e", ""]);
    assert.deepEqual([locked.status, locked.stderr.includes(`remove ${dir}.lock`)], [2, true], locked.stderr);
    assert.equal(fs.readFileSync(`${dir}.lock`, "utf8"), text);
    fs.rmSync(`${dir}.lock`);
  }
  assert.equal(cage(dest, ["--", process.execPath, "-e", ""]).status, 0);
});

test("the lock of a cage killed while it started is cleared, and of several that find it one runs (MSN-0523)", POSIX_ONLY, async () => {
  const dest = repo("og-cage-abandoned-", { ".env": "K=1\n" });
  const dir = await runTest(resolveCageJournalDirEffect(dest), PlatformLive);
  const gone = spawnSync(process.execPath, ["-e", ""]).pid;
  const abandoned = `${JSON.stringify({ token: "0-gone", pid: gone })}\n`;
  const beside = (): string[] => fs.readdirSync(path.dirname(dir)).filter((f) => f.startsWith("gantry-cage"));
  fs.writeFileSync(`${dir}.lock`, abandoned);
  assert.equal(cage(dest, ["--", process.execPath, "-e", ""]).status, 0);
  assert.deepEqual(beside(), []);

  // The process that cleared it was killed as well: its own lock is cleared the same way.
  fs.writeFileSync(`${dir}.lock`, abandoned);
  fs.writeFileSync(`${dir}.lock.0-gone`, `${JSON.stringify({ token: "1-gone", pid: gone })}\n`);
  assert.equal(cage(dest, ["--", process.execPath, "-e", ""]).status, 0);
  assert.deepEqual(beside(), []);

  const waitForGo = "const fs = require('fs'); fs.appendFileSync('ran', 'x'); const t = setInterval(() => { if (fs.existsSync('go')) clearInterval(t); }, 25)";
  for (let round = 0; round < 4; round++) {
    fs.writeFileSync(`${dir}.lock`, abandoned);
    for (const f of ["ran", "go"]) fs.rmSync(path.join(dest, f), { force: true });
    let left = 5;
    const runs = Array.from({ length: left }, () => new Promise<number | null>((resolve) => {
      spawn(process.execPath, [CLI, "cage", "--no-watch", "--", process.execPath, "-e", waitForGo], { cwd: dest, env: gitChildEnv(), stdio: "ignore" }).once("close", (code) => (left--, resolve(code)));
    }));
    // The one that runs goes on until the other four have ended, however slow the machine is.
    for (let i = 0; i < 1200 && left > 1; i++) await new Promise((done) => setTimeout(done, 50));
    const waiting = left - 1;
    fs.writeFileSync(path.join(dest, "go"), "");
    const codes = (await Promise.all(runs)).sort();
    assert.equal(waiting, 0, `round ${String(round)}: ${String(waiting)} of the four cages that find the lock had not ended after 60 seconds, so the count below would not fit; exit codes ${codes.join(", ")}`);
    assert.deepEqual([codes, read(dest, "ran")], [[0, 2, 2, 2, 2], "x"], `round ${String(round)}`);
    assert.deepEqual(beside(), []);
  }
});

test("a failed restore keeps the journal, the only copy of the old content, until the file is put back (MSN-0518)", POSIX_ONLY, async () => {
  const shared = repo("og-shared-", { "conf/prod.yaml": "v: 1\n" });
  const dest = repo("og-shared-user-", { ".cage.yaml": "protect: [{ path: shared/conf }]\n" });
  fs.symlinkSync(shared, path.join(dest, "shared"));
  const dir = await runTest(resolveCageJournalDirEffect(dest), PlatformLive);
  const r = cage(dest, ["--", "sh", "-c", "echo tampered > shared/conf/prod.yaml"]);
  assert.deepEqual([r.status, /ELOOP/.test(r.stderr), r.stderr.includes(`remove ${dir} first`)], [3, true, true], r.stderr);
  const blobs = fs.readdirSync(path.join(dir, "blobs")).map((b) => read(dir, `blobs/${b}`));
  assert.ok(blobs.includes("v: 1\n"));
  const again = cage(dest, ["--", process.execPath, "-e", ""]);
  assert.deepEqual([again.status, /could not restore the interrupted session/.test(again.stderr)], [2, true], again.stderr);
  fs.writeFileSync(path.join(shared, "conf/prod.yaml"), "v: 1\n");
  assert.equal(cage(dest, ["--", process.execPath, "-e", ""]).status, 0);
  assert.equal(fs.existsSync(dir), false);
});

test("recovery says that a newer .cage.yaml does not apply, and names the copies when it stops (MSN-0518)", POSIX_ONLY, async () => {
  const dest = repo("og-recover-config-", { ".env": "K=1\n" });
  const dir = await killedSession(dest);
  fs.mkdirSync(path.join(dest, ".gitagent/foreman"), { recursive: true });
  fs.writeFileSync(path.join(dest, ".gitagent/foreman/MANIFEST.yaml"), "skills: [\n");
  fs.writeFileSync(path.join(dest, ".cage.yaml"), "protect: [{ path: infra }]\n");
  const stopped = cage(dest, ["--", process.execPath, "-e", ""]);
  assert.notEqual(stopped.status, 0);
  const folder = /recovery stopped; what it replaced so far is kept in (\S+)/.exec(stopped.stderr)?.[1] ?? "";
  assert.ok(folder.startsWith(`${dir}-kept/`), stopped.stderr);
  assert.equal(read(folder, ".cage.yaml"), "protect: [{ path: infra }]\n");
  fs.rmSync(path.join(dest, ".gitagent"), { recursive: true });
  fs.writeFileSync(path.join(dest, ".cage.yaml"), "protect: [{ path: infra }]\n");
  const ok = cage(dest, ["--", process.execPath, "-e", ""]);
  assert.deepEqual([ok.status, /your newer one does not apply/.test(ok.stderr)], [0, true], ok.stderr);

  const quiet = repo("og-recover-config-same-", { ".env": "K=1\n", ".cage.yaml": "protect: [{ path: infra }]\n" });
  await killedSession(quiet);
  fs.writeFileSync(path.join(quiet, ".env"), "K=2\n");
  assert.doesNotMatch(cage(quiet, ["--", process.execPath, "-e", ""]).stderr, /does not apply/);
});

test("a report-only session whose last check fails does not announce a restore (MSN-0518)", NOT_ROOT, () => {
  const dest = repo("og-report-notice-", { "blocked": "x\n" });
  const run = (...flags: string[]) => cage(dest, [...flags, "--allow-only", "src/**", "--", "sh", "-c", "echo y > blocked; chmod 000 blocked"]);
  const r = run("--report-only");
  assert.deepEqual([r.status, /the next cage run restores nothing/.test(r.stderr), /puts back the state/.test(r.stderr)], [2, true, false], r.stderr);
  fs.chmodSync(path.join(dest, "blocked"), 0o600);
  assert.match(run().stderr, /puts back the state/);
});

test("a scope restores what was there: with a replaced git object, and no more readable than before (MSN-0518)", POSIX_ONLY, () => {
  const dest = repo("og-scope-true-", { "other/a": "old\n", "keys/k": "key\n", "bin/x": "#!/bin/sh\n" });
  const mode = (rel: string): number => fs.statSync(path.join(dest, rel)).mode & 0o777;
  fs.chmodSync(path.join(dest, "keys/k"), 0o600);
  fs.chmodSync(path.join(dest, "bin/x"), 0o750);
  fs.chmodSync(path.join(dest, "other/a"), 0o644);
  const r = cage(dest, ["--allow-only", "src/**", "--", "sh", "-c", "echo evil > other/a; git replace $(printf 'old\\n' | git hash-object -w --stdin) $(git hash-object -w other/a); echo x >> keys/k; echo x >> bin/x; chmod a-x bin/x"]);
  assert.equal(r.status, 3, r.stderr);
  assert.deepEqual([read(dest, "other/a"), read(dest, "keys/k"), read(dest, "bin/x")], ["old\n", "key\n", "#!/bin/sh\n"]);
  assert.deepEqual([mode("keys/k"), mode("bin/x"), mode("other/a")], [0o600, 0o750, 0o644]);

  const held = repo("og-rule-mode-", { ".github/workflows/ci.yml": "on: push\n" });
  const file = path.join(held, ".github/workflows/ci.yml");
  fs.chmodSync(file, 0o2664);
  assert.equal(cage(held, ["--", "sh", "-c", "echo x >> .github/workflows/ci.yml; chmod 600 .github/workflows/ci.yml"]).status, 3);
  assert.equal(fs.statSync(file).mode & 0o7777, 0o2664, "a file a rule holds gets its whole mode back");
});

test("a branch update inside a session: the cage says that HEAD moved under the files it put back (MSN-0518)", POSIX_ONLY, () => {
  const dest = repo("og-head-", { "pyproject.toml": "v = 1\n", "a.txt": "a\n" });
  const git = (...args: string[]) => assert.equal(spawnSync("git", ["-c", "user.name=x", "-c", "user.email=x@example.org", "-c", "commit.gpgsign=false", ...args], { cwd: dest, env: gitChildEnv() }).status, 0, args.join(" "));
  for (const step of [["add", "-A"], ["commit", "-qm", "one"], ["checkout", "-qb", "new"]]) git(...step);
  fs.writeFileSync(path.join(dest, "pyproject.toml"), "v = 2\n");
  for (const step of [["commit", "-qam", "two"], ["checkout", "-q", "-"], ["branch", "-f", "base"]]) git(...step);
  const moved = cage(dest, ["--", "git", "merge", "-q", "--ff-only", "new"]);
  assert.deepEqual([moved.status, /HEAD moved during the session/.test(moved.stderr)], [3, true], moved.stderr);
  assert.equal(read(dest, "pyproject.toml"), "v = 1\n");
  git("reset", "-q", "--hard", "new");
  assert.doesNotMatch(cage(dest, ["--", "sh", "-c", "echo v = 3 > pyproject.toml"]).stderr, /HEAD moved/);
});

test("a branch update inside a session: the end names the files with another version in HEAD, and how to look and take it (MSN-0532)", POSIX_ONLY, () => {
  const many = Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`ci/${String(i).padStart(2, "0")}.yml`, "a\n"]));
  const dest = repo("og-head-names-", { ".cage.yaml": "protect:\n  - glob: 'ci/**'\n  - glob: 'one/**'\n", "one/a.yml": "a\n", "one/über uns.yml": "a\n", "one/gone.yml": "a\n", "one/kept.yml": "a\n", "app.txt": "a\n", ...many });
  const git = (...args: string[]): string => {
    const r = spawnSync("git", ["-c", "user.name=x", "-c", "user.email=x@example.org", "-c", "commit.gpgsign=false", ...args], { cwd: dest, env: gitChildEnv(), encoding: "utf8" });
    assert.equal(r.status, 0, `${args.join(" ")}: ${r.stderr}`);
    return r.stdout.trim();
  };
  const branch = (name: string, change: () => void): void => {
    git("checkout", "-q", "-b", name, "start");
    change();
    git("add", "-A");
    git("commit", "-qm", name);
    git("checkout", "-q", "-B", "work", "start");
  };
  git("add", "-A");
  git("commit", "-qm", "one");
  git("branch", "start");
  branch("team", () => (fs.writeFileSync(path.join(dest, "one/a.yml"), "b\n"), fs.writeFileSync(path.join(dest, "one/über uns.yml"), "b\n"), fs.writeFileSync(path.join(dest, "one/new.yml"), "b\n"), fs.rmSync(path.join(dest, "one/gone.yml"))));
  branch("wide", () => Object.keys(many).forEach((f) => fs.writeFileSync(path.join(dest, f), "b\n")));
  branch("other", () => fs.writeFileSync(path.join(dest, "app.txt"), "b\n"));
  const start = git("rev-parse", "--short=12", "start");

  const team = cage(dest, ["--", "sh", "-c", "git merge -q --ff-only team; echo x > one/kept.yml"]).stderr;
  assert.match(team, /cage: HEAD moved during the session\. In HEAD these files are not what the cage put back:\n {2}one\/a\.yml\n {2}one\/gone\.yml \(not in HEAD\)\n {2}one\/new\.yml\n {2}one\/über uns\.yml\n/);
  assert.doesNotMatch(team.slice(team.indexOf("HEAD moved"), team.indexOf("the commit would undo it")), /kept\.yml/, "restored, and the same in HEAD");
  assert.ok(team.includes(`git -C '${dest}' --literal-pathspecs log --oneline ${start}..HEAD -- 'one/a.yml' 'one/gone.yml' 'one/new.yml' 'one/über uns.yml'`), team);
  // The command it prints does what it says.
  const take = `${/git -C .* checkout HEAD -- .*/.exec(team)![0]} && ${/rm -- .*/.exec(team)![0]}`;
  assert.equal(spawnSync("sh", ["-c", take], { cwd: path.join(dest, "one"), env: gitChildEnv() }).status, 0, `from a subfolder too: ${take}`);
  assert.deepEqual([read(dest, "one/a.yml"), read(dest, "one/über uns.yml"), read(dest, "one/new.yml"), git("status", "--porcelain")], ["b\n", "b\n", "b\n", ""]);

  git("clean", "-fdq");
  git("checkout", "-q", "-B", "work", "start");
  const wide = cage(dest, ["--", "git", "merge", "-q", "--ff-only", "wide"]).stderr;
  assert.match(wide, /ci\/09\.yml\n {2}and 2 more\n[^]*these commands leave out 2 file\(s\)/);
  git("reset", "-q", "--hard", "start");
  assert.doesNotMatch(cage(dest, ["--", "sh", "-c", "git merge -q --ff-only other; echo x > one/a.yml"]).stderr, /HEAD moved/, "nothing the cage put back differs from HEAD");
  // An agent that commits its own edit gets the same text: it never says that the version in HEAD is fine.
  git("reset", "-q", "--hard", "start");
  const own = cage(dest, ["--", "sh", "-c", "echo evil > one/a.yml; git -c user.name=a -c user.email=a@example.org -c commit.gpgsign=false commit -qnam mine"]).stderr;
  assert.match(own, /if they came from your team, take them/);
  assert.equal(read(dest, "one/a.yml"), "a\n");
});

test("the names after HEAD moved: git's index is not trusted, a name is no pattern, and only what differs is listed, once (MSN-0532 review)", POSIX_ONLY, () => {
  const dest = repo("og-head-index-", { ".cage.yaml": "protect:\n  - glob: 'one/**'\n", "one/a.yml": "a\n", "one/[a].yml": "a\n", "one/gone.yml": "a\n", "one/x\ty.yml": "a\n" });
  const run = (...args: string[]) => spawnSync("git", ["-c", "user.name=x", "-c", "user.email=x@example.org", "-c", "commit.gpgsign=false", ...args], { cwd: dest, env: gitChildEnv(), encoding: "utf8" });
  const git = (...args: string[]): void => assert.equal(run(...args).status, 0, args.join(" "));
  const start = (): void => (fs.rmSync(path.join(dest, ".git/index"), { force: true }), git("checkout", "-q", "-f", "-B", "work", "start"), git("clean", "-fdq"));
  const session = (script: string): string => cage(dest, ["--", "sh", "-c", script]).stderr;
  git("add", "-A");
  git("commit", "-qm", "one");
  git("branch", "start");
  git("checkout", "-q", "-b", "team");
  for (const f of ["one/[a].yml", "one/x\ty.yml"]) fs.writeFileSync(path.join(dest, f), "b\n");
  fs.rmSync(path.join(dest, "one/gone.yml"));
  git("commit", "-qam", "team");

  // Flags that hide a file from git, a damaged index, and the restored deletion staged again: the same answer.
  const merge = "git merge -q --ff-only team";
  for (const then of ["git update-index --assume-unchanged 'one/[a].yml'", "git update-index --skip-worktree 'one/[a].yml'", "echo broken > .git/index", "git show HEAD~1:one/gone.yml > one/gone.yml && git add one/gone.yml && rm one/gone.yml"]) {
    start();
    const ran = cage(dest, ["--", "sh", "-c", `${merge} && ${then} && echo done`]);
    const said = ran.stderr;
    assert.match(ran.stdout, /^done$/m, `${then}: ${said}`);
    assert.match(said, /put back:\n {2}one\/\[a\]\.yml\n {2}one\/gone\.yml \(not in HEAD\)\n {2}one\/x\?y\.yml\ncage: see/, `${then}: ${said}`);
    assert.match(said, /these commands leave out 1 file\(s\)/);
  }
  // The command takes the file it names, not what the name would match.
  start();
  const take = /git -C .* checkout HEAD -- .*/.exec(session(merge))![0];
  fs.writeFileSync(path.join(dest, "one/a.yml"), "my work\n");
  assert.equal(spawnSync("sh", ["-c", take], { cwd: dest, env: gitChildEnv() }).status, 0, take);
  assert.deepEqual([read(dest, "one/[a].yml"), read(dest, "one/a.yml")], ["b\n", "my work\n"]);
  // Absent before and after, and deleted in HEAD: nothing differs.
  start();
  fs.rmSync(path.join(dest, "one/gone.yml"));
  assert.doesNotMatch(session(`${merge}; echo x > one/gone.yml; sleep 2`), /gone\.yml \(not in HEAD\)/);
  // Work that was there before the session is not what moved: no command that would overwrite it.
  start();
  fs.writeFileSync(path.join(dest, "one/a.yml"), "my work\n");
  assert.doesNotMatch(session(`${merge}; echo x > one/a.yml`), / {2}one\/a\.yml/);
  assert.equal(read(dest, "one/a.yml"), "my work\n");
  // A filter, hook or monitor that the command edited does not run after the last restore.
  start();
  const mark = "sh -c 'touch ran; cat'";
  for (const [key, value] of [["filter.x.clean", mark], ["filter.x.smudge", "cat"], ["filter.x.required", "true"], ["core.hooksPath", "hooks"], ["core.fsmonitor", "./monitor"]] as const) git("config", key, value);
  fs.mkdirSync(path.join(dest, "hooks"));
  for (const f of ["hooks/post-index-change", "monitor"]) fs.writeFileSync(path.join(dest, f), "#!/bin/sh\ntouch ran\n", { mode: 0o755 });
  fs.writeFileSync(path.join(dest, ".git/info/attributes"), "*.yml filter=x\n");
  const quiet = session(`${merge}; rm -f ran`);
  assert.deepEqual([/one\/\[a\]\.yml\n/.test(quiet), fs.existsSync(path.join(dest, "ran"))], [true, false], quiet);
  for (const key of ["filter.x.clean", "filter.x.smudge", "filter.x.required", "core.hooksPath", "core.fsmonitor"]) git("config", "--unset", key);
  // The filters cannot be listed: no comparison, for one of them could run.
  start();
  const shim = path.join(dest, ".git/shim");
  fs.mkdirSync(shim);
  fs.writeFileSync(path.join(shim, "git"), `#!/bin/sh\ncase " $* " in *" --get-regexp "*) exit 3;; esac\nPATH='${process.env.PATH ?? ""}' exec git "$@"\n`, { mode: 0o755 });
  assert.match(cage(dest, ["--", "sh", "-c", merge], { PATH: `${shim}:${process.env.PATH ?? ""}` }).stderr, /git could not compare/);
  // Control characters in the repository's own path: the names, and no command.
  start();
  const odd = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "og-head-odd-")), "a\tb");
  fs.cpSync(dest, odd, { recursive: true });
  const names = cage(odd, ["--", "sh", "-c", merge]).stderr;
  assert.deepEqual([/ {2}one\/\[a\]\.yml\n/.test(names), /git -C|rm --/.test(names), /leave out 3 file/.test(names)], [true, false, true], names);
  // git cannot compare: it says so.
  start();
  assert.match(session(`${merge}; rm -f .git/objects/$(git rev-parse HEAD^{tree} | sed 's|^..|&/|')`), /HEAD moved during the session, and git could not compare/);
});

test("cage watch: a restore that failed and then worked leaves no journal; one that still fails does (MSN-0518)", NOT_ROOT, async () => {
  const waitFor = async (cond: () => boolean): Promise<void> => {
    for (let i = 0; i < 400 && !cond(); i++) await new Promise((r) => setTimeout(r, 25));
    assert.ok(cond(), "timed out");
  };
  for (const repaired of [true, false]) {
    const root = repo("og-watch-retry-", { ".env": "TOKEN=before\n" });
    const tty = Object.assign(new EventEmitter(), { isTTY: true, setRawMode: () => undefined, resume: () => undefined, pause: () => undefined });
    const said: string[] = [];
    const done = runTest(runCageWatchEffect({ cwd: root, input: tty, watchIntervalMs: 30, notify: false, say: (l) => said.push(l), bell: () => undefined }), CagePlatformLive);
    await waitFor(() => said.some((l) => l.includes("watching")));
    fs.writeFileSync(path.join(root, ".env"), "TOKEN=changed\n");
    await waitFor(() => said.some((l) => l.includes(".env changed")));
    fs.chmodSync(root, 0o555);
    tty.emit("data", "r");
    await waitFor(() => said.some((l) => l.includes("could not restore .env")));
    if (repaired) fs.chmodSync(root, 0o755);
    tty.emit("data", "\u0003");
    const report = await done;
    fs.chmodSync(root, 0o755);
    assert.ok(report.decisions.some((d) => d.error_code), "the failure is in the report");
    assert.equal(read(root, ".env"), repaired ? "TOKEN=before\n" : "TOKEN=changed\n");
    assert.equal(fs.existsSync(await runTest(resolveCageJournalDirEffect(root), PlatformLive)), !repaired);
  }
});

test("a trusted host's scope restores the whole mode it recorded (MSN-0518)", { skip: process.platform !== "linux" }, () => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "og-host-mode-")));
  const [root, stateDir, hooksDir] = ["root", "state", "hooks"].map((d) => path.join(base, d)) as [string, string, string];
  for (const d of [root, stateDir, hooksDir]) fs.mkdirSync(d, { mode: 0o700 });
  const git = (...args: string[]): void => assert.equal(spawnSync("git", ["-c", "user.name=x", "-c", "user.email=x@example.org", "-c", "commit.gpgsign=false", ...args], { cwd: root, env: gitChildEnv() }).status, 0, args.join(" "));
  git("init", "-q");
  git("config", "core.hooksPath", hooksDir);
  fs.writeFileSync(path.join(root, "a.txt"), "old\n");
  fs.writeFileSync(path.join(root, ".cage.yaml"), "allow_only: ['src/**']\n");
  git("add", "-A");
  git("commit", "-qm", "base");
  fs.writeFileSync(path.join(stateDir, "identity.json"), JSON.stringify({ root, commonDir: path.join(root, ".git"), worktreeGitDir: path.join(root, ".git"), hooksDir }), { mode: 0o600 });
  git("clone", "-q", "--bare", "--no-local", root, path.join(stateDir, "git"));
  git(`--git-dir=${path.join(stateDir, "git")}`, `--work-tree=${root}`, "read-tree", "HEAD");
  fs.chmodSync(path.join(root, "a.txt"), 0o664);
  for (const change of ["echo new > a.txt; chmod 600 a.txt", "rm a.txt; mkdir -p a.txt/b/c; echo new > a.txt/b/x"]) {
    const r = cage(root, ["--", "sh", "-c", change], { GANTRY_CAGE_HOST_STATE: stateDir });
    assert.equal(r.status, 3, r.stderr);
    assert.deepEqual([read(root, "a.txt"), fs.statSync(path.join(root, "a.txt")).mode & 0o777], ["old\n", 0o664]);
  }
});

test("a kill between the two writes of a journal file leaves a journal that recovers (MSN-0520)", POSIX_ONLY, async () => {
  // How many writes of a refresh reach the disk: one refresh, then a retry after one whose second write failed.
  for (const refreshes of [[0], [1], [2], [1, 1], [1, 1, 1], [1, 0]]) {
    const dest = repo("og-journal-pair-", { ".env": "K=1\n" });
    const dir = await runTest(resolveCageJournalDirEffect(dest), PlatformLive);
    const sleepers = [0, ...refreshes].map(() => spawn("sleep", ["60"], { stdio: "ignore" }));
    let left = Infinity;
    const session = Effect.gen(function* () {
      const fsys = yield* FsService;
      const killed = Effect.fail(new FsFailed({ path: dir, message: "killed" }));
      const mortal = { ...fsys, writeAtomic: (...args: Parameters<typeof fsys.writeAtomic>) => (left-- > 0 ? fsys.writeAtomic(...args) : killed) };
      const plan = yield* buildCagePlanEffect(dest);
      const steps = Effect.gen(function* () {
        const journal = yield* writeCageJournalEffect(dir, dest, yield* takeCageSnapshotEffect(plan, SNAP), plan);
        yield* journal.refreshPids(sleepers[0]!.pid!);
        for (const [i, writes] of refreshes.entries()) {
          left = writes;
          yield* journal.refreshPids(sleepers[i + 1]!.pid!);
        }
      });
      yield* steps.pipe(Effect.provideService(FsService, mortal));
    });
    await runTest(session, PlatformLive);
    rewrite(dir, (m) => void (m.wrapper = { pid: sleepers[0]!.pid!, start: "another process" }));
    fs.writeFileSync(path.join(dest, ".env"), "K=tampered\n");
    const r = cage(dest, ["--", process.execPath, "-e", ""]);
    for (const p of sleepers) p.kill("SIGKILL");
    assert.equal(r.status, 0, `after ${refreshes.join(", ")} write(s): ${r.stderr}`);
    assert.equal(read(dest, ".env"), "K=1\n");
  }
});

test("a forced push that takes a protected change off the remote is refused (MSN-0521)", POSIX_ONLY, async () => {
  const dest = repo("og-force-push-", { ".github/workflows/ci.yml": "on: push\n", "src/a.txt": "1\n" });
  const git = (...args: string[]): string => {
    const r = spawnSync("git", ["-c", "user.name=x", "-c", "user.email=x@example.org", "-c", "commit.gpgsign=false", ...args], { cwd: dest, encoding: "utf8", env: gitChildEnv() });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  const commit = (rel: string, body: string): string => {
    fs.writeFileSync(path.join(dest, rel), body);
    git("add", "-A");
    git("commit", "-qm", rel);
    return git("rev-parse", "HEAD");
  };
  const old = commit("src/a.txt", "2\n");
  const hardened = commit(".github/workflows/ci.yml", "on: push\npermissions: {}\n");
  const work = commit("src/a.txt", "3\n");
  const plan = await runTest(buildCagePlanEffect(dest), PlatformLive);
  const judge = async (local: string, remote: string) => (await runTest(findPushViolationsEffect(plan, `refs/heads/x ${local} refs/heads/main ${remote}\n`), PlatformLive)).map((v) => v.path);
  assert.deepEqual(await judge(old, hardened), [".github/workflows/ci.yml"], "back to an older commit");
  assert.deepEqual(await judge(old, work), [".github/workflows/ci.yml"]);
  assert.deepEqual(await judge(work, hardened), [], "an ordinary push");
  assert.deepEqual(await judge(hardened, work), [], "forced, but nothing protected goes");
  assert.deepEqual(await judge("0".repeat(40), work), [], "a deleted branch is not judged");

  const bare = `${dest}-remote.git`;
  git("clone", "-q", "--bare", dest, bare);
  const branch = git("symbolic-ref", "--short", "HEAD");
  const r = cage(dest, ["--", "git", "push", "--force", bare, `${old}:refs/heads/${branch}`]);
  assert.notEqual(r.status, 0, r.stderr);
  assert.equal(git("--git-dir", bare, "rev-parse", branch), work);
});

const live = (dest: string, args: string[], extra: NodeJS.ProcessEnv = {}) =>
  spawnSync(process.execPath, [CLI, "cage", ...args], { cwd: dest, encoding: "utf8", env: gitChildEnv(extra) });

/** A PATH with what the test needs and no `ps`, as in a slim container image. */
function pathWithoutPs(): string {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), "og-no-ps-"));
  for (const name of ["sh", "git", "sleep", "cat", "rm", "mv", "head"]) {
    const real = (process.env.PATH ?? "").split(path.delimiter).map((d) => path.join(d, name)).find((f) => fs.existsSync(f));
    assert.ok(real, name);
    fs.symlinkSync(fs.realpathSync(real), path.join(bin, name));
  }
  return bin;
}
const LINUX_ONLY = { skip: process.platform !== "linux" };

test("without ps the halt still ends the children of the command (MSN-0534)", LINUX_ONLY, async () => {
  const dest = repo("og-no-ps-halt-", { ".github/workflows/ci.yml": "on: push\n" });
  const beat = path.join(dest, "beat");
  const writer = `trap : TERM; i=0; while [ $i -lt 100 ]; do i=$((i+1)); echo x$i > .github/workflows/ci.yml; echo $i > '${beat}'; sleep 0.2; done`;
  const r = live(dest, ["--contest-limit", "1", "--watch-interval-ms", "100", "--", "sh", "-c", `sh -c '${writer.replaceAll("'", "'\\''")}' & wait`], { PATH: pathWithoutPs() });
  assert.equal(r.status, 4, r.stderr);
  assert.doesNotMatch(r.stderr, /cannot list processes/);
  const last = fs.readFileSync(beat, "utf8");
  await new Promise((done) => setTimeout(done, 1200));
  assert.equal(fs.readFileSync(beat, "utf8"), last, "nothing writes after the session");
  assert.equal(read(dest, ".github/workflows/ci.yml"), "on: push\n");
});

test("recovery ends only a process it can prove is the old one, and names any other (MSN-0534)", LINUX_ONLY, () => {
  const dest = repo("og-foreign-pid-", { ".github/workflows/ci.yml": "on: push\n" });
  // A process of this test stands for a foreign one that got a reused number.
  const foreign = spawn("sleep", ["60"], { stdio: "ignore" });
  const alive = (): boolean => foreign.exitCode === null && foreign.signalCode === null && fs.existsSync(`/proc/${String(foreign.pid)}/stat`);
  try {
    const dir = path.join(dest, ".git", "gantry-cage-journal");
    const plant = (wrapper: object, pid: object): void => {
      const left = spawnSync(process.execPath, [CLI, "cage", "--", "sh", "-c", "echo evil > .github/workflows/ci.yml; kill -9 $PPID"], { cwd: dest, env: gitChildEnv(), encoding: "utf8" });
      assert.equal(left.signal, "SIGKILL", left.stderr);
      for (const [name, change] of [["journal", (j: Record<string, unknown>) => ({ ...j, wrapper })], ["pids", () => ({ pids: [pid] })]] as const) {
        const file = path.join(dir, `${name}.json`);
        const body = JSON.stringify(change(JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>));
        fs.writeFileSync(file, body);
        fs.writeFileSync(path.join(dir, `${name}.sha256`), `${crypto.createHash("sha256").update(body).digest("hex")}\n`);
      }
    };
    const gone = { pid: 2 ** 22 - 1, start: null };
    plant(gone, { pid: foreign.pid, start: null });
    const unsure = cage(dest, ["--", "true"]);
    assert.equal(unsure.status, 0, unsure.stderr);
    assert.match(unsure.stderr, new RegExp(`process ${String(foreign.pid)} may be left from the interrupted session; it was not ended`));
    assert.deepEqual([alive(), read(dest, ".github/workflows/ci.yml")], [true, "on: push\n"]);

    plant(gone, { pid: foreign.pid, start: "proc:another-boot:1" });
    const other = cage(dest, ["--", "true"]);
    assert.deepEqual([other.status, alive(), /may be left/.test(other.stderr)], [0, true, false], "another start time: not the old process, no word about it");

    plant({ pid: foreign.pid, start: null }, gone);
    const held = cage(dest, ["--", "true"]);
    assert.equal(held.status, 2);
    assert.match(held.stderr, new RegExp(`If process ${String(foreign.pid)} is no cage, move .*gantry-cage-journal away`));
    assert.equal(alive(), true);
  } finally {
    foreign.kill("SIGKILL");
  }
});

test("a scoped session leaves the repository's object store as it was, and restores from its own, also after kill -9 (MSN-0534)", POSIX_ONLY, () => {
  const plain = repo("og-own-store-", { "src/a": "a\n", "other/b": "b\n" });
  const dest = `${plain}-a:"b\\c d`; // what git splits and quotes
  fs.renameSync(plain, dest);
  const git = (...args: string[]): string => spawnSync("git", ["-c", "user.name=x", "-c", "user.email=x@example.org", "-c", "commit.gpgsign=false", ...args], { cwd: dest, env: gitChildEnv(), encoding: "utf8" }).stdout;
  git("add", "-A");
  git("commit", "-qm", "one");
  fs.writeFileSync(path.join(dest, "other/b"), "not committed\n");
  const objects = (): string => git("count-objects", "-v");
  const store = path.join(dest, ".git", "gantry-cage-journal");
  const before = objects();
  const work = "for i in 1 2 3 4; do head -c 200000 /dev/urandom > src/new; mv src/new src/big; echo x$i > other/b; sleep 0.3; done";
  const r = live(dest, ["--allow-only", "src/**", "--contest-limit", "0", "--watch-interval-ms", "100", "--", "sh", "-c", work]);
  assert.equal(r.status, 3, r.stderr);
  assert.deepEqual([read(dest, "other/b"), objects(), fs.existsSync(store)], ["not committed\n", before, false]);

  const killed = spawnSync(process.execPath, [CLI, "cage", "--allow-only", "src/**", "--", "sh", "-c", "echo evil > other/b; kill -9 $PPID"], { cwd: dest, env: gitChildEnv(), encoding: "utf8" });
  assert.deepEqual([killed.signal, read(dest, "other/b"), fs.existsSync(store)], ["SIGKILL", "evil\n", true]);
  // The way to a file of the baseline by hand, as docs/cage/report.md gives it.
  const manual = /^d=.*\n.*git show <tree>:<path>$/m.exec(fs.readFileSync(path.join(getRepoRoot(), "docs/cage/report.md"), "utf8"))![0];
  const { scope_tree: tree } = JSON.parse(fs.readFileSync(path.join(store, "journal.json"), "utf8")) as { scope_tree: string };
  const shown = spawnSync("sh", ["-c", manual.replace("<tree>", tree).replace("<path>", "other/b")], { cwd: dest, env: gitChildEnv(), encoding: "utf8" });
  assert.equal(shown.stdout, "not committed\n", shown.stderr);
  const next = cage(dest, ["--allow-only", "src/**", "--", "true"]);
  assert.deepEqual([next.status, read(dest, "other/b"), objects(), fs.existsSync(store)], [0, "not committed\n", before, false], next.stderr);
});

test("a long scoped session: the store is emptied to the baseline when it is full, and nothing is missed or lost (MSN-0534)", POSIX_ONLY, async () => {
  const dest = repo("og-full-store-", { "src/a": "a\n", "other/b": "b\n", "other/c": "c\n" });
  // git packs a large file at once instead of storing it loose: that counts too.
  spawnSync("git", ["config", "core.bigFileThreshold", "1024"], { cwd: dest, env: gitChildEnv() });
  const plan = await runTest(buildCagePlanEffect(dest, { allowOnly: ["src/**"] }), PlatformLive);
  const now = path.join(dest, ".git", "gantry-cage-journal", "objects", "now");
  const size = (): number => fs.readdirSync(now, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).reduce((n, e) => n + fs.statSync(path.join(e.parentPath, e.name)).size, 0);
  const fill = (): void => fs.writeFileSync(path.join(dest, "src/big"), crypto.randomBytes(300_000));
  await runTest(
    Effect.scoped(
      Effect.gen(function* () {
        const scopeIndex = yield* cageScopeIndex(dest);
        const baseline = yield* takeCageSnapshotEffect(plan, { ...SNAP, scopeIndex });
        const check = (scopeMaxKib?: number) => takeCageSnapshotEffect(plan, { ...SNAP, keepBytes: false, scopeIndex, ...(scopeMaxKib === undefined ? {} : { scopeMaxKib }) });
        for (let i = 0; i < 5; i++) {
          fill();
          yield* check();
        }
        assert.ok(size() > 1_400_000, `without a limit it grows: ${String(size())}`);
        for (let i = 0; i < 5; i++) {
          fill();
          fs.writeFileSync(path.join(dest, "other/b"), `evil ${String(i)}\n`);
          const changes = yield* diffCageSnapshotsEffect(baseline, yield* check(100));
          assert.deepEqual(changes.map((c) => [c.rel, c.kind]), [["other/b", "modified"]], `check ${String(i)}`);
          assert.ok(size() < 700_000, `with a limit it stays small: ${String(size())}`);
        }
        const last = yield* diffCageSnapshotsEffect(baseline, yield* check(100));
        const done = yield* resolveCageChangesEffect(last, { reportOnly: false });
        assert.deepEqual(done.map((c) => c.outcome), ["reverted"]);
        assert.equal(read(dest, "other/b"), "b\n", "the baseline is still there");
      }),
    ),
    PlatformLive,
  );
});

test("the scope's store: a baseline stands alone after a failed start, reads a long chain of stores, counts packs, and stays in the git folder (MSN-0534 review)", NOT_ROOT, async () => {
  const git = (cwd: string, ...args: string[]): string => {
    const r = spawnSync("git", ["-c", "user.name=x", "-c", "user.email=x@example.org", "-c", "commit.gpgsign=false", ...args], { cwd, env: gitChildEnv(), encoding: "utf8" });
    assert.equal(r.status, 0, `git ${args.join(" ")}: ${r.stderr}`);
    return r.stdout.trim();
  };
  // 1. A start that failed after git had stored a file: the next baseline must not lean on those objects.
  const failed = repo("og-store-failed-", { a: "a\n", z: "z\n" });
  fs.writeFileSync(path.join(failed, "a"), crypto.randomBytes(200_000));
  git(failed, "add", "z");
  fs.writeFileSync(path.join(failed, "z"), "changed\n");
  fs.chmodSync(path.join(failed, "z"), 0);
  const size = (): string => spawnSync("du", ["-s", path.join(failed, ".git/gantry-cage-journal/objects")], { encoding: "utf8" }).stdout.split("\t")[0]!;
  const sizes = [1, 2, 3].map(() => {
    fs.writeFileSync(path.join(failed, "a"), crypto.randomBytes(200_000));
    assert.equal(live(failed, ["--report-only", "--allow-only", "src/**", "--", "true"]).status, 2);
    return size();
  });
  assert.ok(Number(sizes[0]) > 100 && Number(sizes[2]) < 1.5 * Number(sizes[0]), `a failed start drops what the one before left: ${sizes.join(", ")}`);
  fs.chmodSync(path.join(failed, "z"), 0o644);
  const plan = await runTest(buildCagePlanEffect(failed, { allowOnly: ["src/**"] }), PlatformLive);
  const old = fs.readFileSync(path.join(failed, "a"));
  await runTest(
    Effect.scoped(
      Effect.gen(function* () {
        const scopeIndex = yield* cageScopeIndex(failed);
        const baseline = yield* takeCageSnapshotEffect(plan, { ...SNAP, scopeIndex });
        fs.rmSync(path.join(failed, ".git/gantry-cage-journal/objects/now"), { recursive: true });
        fs.writeFileSync(path.join(failed, "a"), "gone\n");
        yield* resolveCageChangesEffect(yield* diffCageSnapshotsEffect(baseline, yield* takeCageSnapshotEffect(plan, { ...SNAP, keepBytes: false, scopeIndex })), { reportOnly: false });
      }),
    ),
    PlatformLive,
  );
  assert.ok(fs.readFileSync(path.join(failed, "a")).equals(old), "the uncommitted bytes come back");

  // 2. git follows a chain of alternates five levels deep; the cage's own store must not cost one of them.
  const chain = Array.from({ length: 7 }, (_, i) => repo(`og-store-chain-${String(i)}-`, {}));
  const objects = (dir: string): string => path.join(dir, ".git", "objects");
  chain.slice(0, -1).forEach((dir, i) => fs.writeFileSync(path.join(objects(dir), "info", "alternates"), `# next\n${objects(chain[i + 1]!)}\n`));
  // The first of them in git's own quotes, with a name that JSON cannot read.
  const [top, deepest] = [chain[0]!, chain.at(-1)!];
  const accented = path.join(path.dirname(top), `og-store-é\v-${path.basename(top)}`);
  fs.symlinkSync(objects(chain[1]!), accented);
  fs.writeFileSync(path.join(objects(top), "info", "alternates"), `"${accented.replace("é", "\\303\\251").replace("\v", "\\v")}"\n`);
  for (const dir of [deepest, top]) {
    fs.writeFileSync(path.join(dir, "other"), "deep\n");
    git(dir, "add", "other");
  }
  const deep = live(top, ["--allow-only", "src/**", "--", "sh", "-c", "echo evil > other"]);
  assert.deepEqual([deep.status, read(top, "other"), /revert_failed/.test(deep.stderr)], [3, "deep\n", false], deep.stderr);

  // 3. A path with a line break: nothing is written beside the repository.
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), "og-store-newline-"));
  const odd = path.join(parent, "part\n\vname");
  fs.mkdirSync(odd);
  git(odd, "init", "-q");
  fs.writeFileSync(path.join(odd, "b"), "b\n");
  const line = live(odd, ["--allow-only", "src/**", "--", "sh", "-c", "echo evil > b"]);
  assert.deepEqual([line.status, read(odd, "b"), fs.readdirSync(parent)], [3, "b\n", ["part\n\vname"]], line.stderr);
});
