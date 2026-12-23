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
import { spawn, spawnSync } from "node:child_process";
import { runTest } from "#core/testing/run-test.js";
import { CagePlatformLive, PlatformLive } from "#git/platform.js";
import { gitChildEnv } from "#git/git-env.js";
import { recoverCageJournalEffect, resolveCageJournalDirEffect } from "#cage/cage-journal.js";
import { startCageWatch } from "#cage/cage-watch.js";
import { buildCagePlanEffect } from "#cage/cage-rules.js";
import { takeCageSnapshotEffect } from "#cage/cage-snapshot.js";
import { FsFailed } from "#git/services.js";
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
  assert.match(r.stderr, /\.env: EACCES.*what it replaced so far is kept in .*gantry-cage-journal-kept/);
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
