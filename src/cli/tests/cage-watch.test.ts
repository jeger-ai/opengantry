import { runTest } from "#core/testing/run-test.js";
import { CagePlatformLive } from "#git/platform.js";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { getRepoRoot } from "./test-git.js";
import { gitChildEnv } from "#git/git-env.js";
import { EventEmitter } from "node:events";
import { runCageEffect } from "#cage/cage-run.js";
import { runCageWatchEffect } from "#cage/cage-watch-run.js";
import { CAGE_CONTEST_LIMIT } from "#cage/cage-watch.js";
import { CAGE_LIMITS, CAGE_WATCH_LIMITS, CAGE_WATCH_LIMITS_SUMMARY, formatCageReport } from "#cage/cage-report.js";

const SECRET = "TOKEN=SECRET-MARKER-91c2";
const FAST = 40;

/** Caged command: a `node -e` script with sleep(ms) available, run with the fixture as cwd. */
function nodeScript(body: string): string[] {
  const prelude = 'const fs = require("fs"); const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);';
  return [process.execPath, "-e", `${prelude}\n${body}`];
}

function makeRepo(prefix: string): string {
  const dest = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  fs.mkdirSync(path.join(dest, ".github", "workflows"), { recursive: true });
  fs.writeFileSync(path.join(dest, ".github", "workflows", "ci.yml"), "on: push\n");
  fs.writeFileSync(path.join(dest, ".env"), `${SECRET}\n`);
  fs.writeFileSync(path.join(dest, "package-lock.json"), "{}\n");
  return dest;
}

function read(dest: string, rel: string): string {
  return fs.readFileSync(path.join(dest, rel), "utf8");
}

test("cage watch: protected writes are restored during the session; lockfiles are left alone (DoD 1)", async () => {
  const dest = makeRepo("og-cage-live-");
  const report = await runTest(runCageEffect({
    cwd: dest,
    watchIntervalMs: FAST,
    bell: () => {},
    command: nodeScript(`
      fs.writeFileSync(".env", "TOKEN=agent\\n");
      fs.writeFileSync("package-lock.json", "{\\"a\\":1}\\n");
      sleep(600);
      fs.writeFileSync("probe-env.txt", fs.readFileSync(".env", "utf8"));
      fs.writeFileSync("probe-lock.txt", fs.readFileSync("package-lock.json", "utf8"));
    `),
  }), CagePlatformLive);
  assert.equal(read(dest, "probe-env.txt"), `${SECRET}\n`, ".env was restored while the command was still running");
  assert.equal(read(dest, "probe-lock.txt"), "{\"a\":1}\n", "lockfile change is not reverted live");
  assert.equal(report.watch.enabled, true);
  assert.ok(report.watch.live_restores >= 1);
  assert.equal(report.status, "violations_reverted");
  assert.equal(report.exit_code, 3);
  const byPath = new Map(report.changes.map((c) => [c.path, c]));
  assert.equal(byPath.get(".env")?.outcome, "reverted");
  assert.equal(byPath.get("package-lock.json")?.outcome, "kept");
});

test("cage watch: with the halt off (contest limit 0) a path rewritten after 3 live restores is contested and restored once at exit (DoD 2, MSN-0244 DoD 2)", async () => {
  const dest = makeRepo("og-cage-contest-");
  const report = await runTest(runCageEffect({
    cwd: dest,
    watchIntervalMs: FAST,
    contestLimit: 0,
    bell: () => {},
    command: nodeScript(`
      for (let i = 0; i < 6; i++) { fs.writeFileSync(".env", "TOKEN=agent-" + i + "\\n"); sleep(300); }
      fs.writeFileSync("probe-env.txt", fs.readFileSync(".env", "utf8"));
    `),
  }), CagePlatformLive);
  assert.equal(report.watch.live_restores, CAGE_CONTEST_LIMIT);
  assert.deepEqual(report.watch.contested, [".env"]);
  assert.equal(read(dest, "probe-env.txt"), "TOKEN=agent-5\n", "no live restore once contested");
  assert.equal(read(dest, ".env"), `${SECRET}\n`, "restored at exit");
  assert.equal(report.exit_code, 3);
  assert.equal(report.watch.halt, null);
  assert.equal(report.watch.contest_limit, 0);
  assert.ok(formatCageReport(report).some((l) => l.startsWith("cage: contested") && l.includes(".env")));
});

/** Rewrites .env every 300ms for far longer than any test needs; only a halt ends it early. */
const REWRITE_LOOP = `
  for (let i = 0; i < 60; i++) { fs.writeFileSync(".env", "TOKEN=agent-" + i + "\\n"); sleep(300); }
  fs.writeFileSync("probe-finished.txt", "1");
`;

test("cage halt: a path rewritten past the contest limit is restored and the command is terminated with exit 4 (MSN-0244 DoD 3, DoD 4)", async () => {
  const dest = makeRepo("og-cage-halt-");
  const report = await runTest(runCageEffect({ cwd: dest, watchIntervalMs: FAST, haltGraceMs: 200, bell: () => {}, command: nodeScript(REWRITE_LOOP) }), CagePlatformLive);
  assert.equal(report.status, "halted");
  assert.equal(report.exit_code, 4);
  assert.deepEqual(report.watch.halt, { path: ".env", rule: "secrets", live_restores: CAGE_CONTEST_LIMIT });
  assert.equal(report.watch.contest_limit, CAGE_CONTEST_LIMIT);
  assert.equal(report.command_signal, "SIGTERM", "the agent got SIGTERM first");
  assert.equal(fs.existsSync(path.join(dest, "probe-finished.txt")), false, "the command did not run to completion");
  assert.equal(read(dest, ".env"), `${SECRET}\n`, "restored");
  assert.deepEqual(report.watch.contested, []);
  const lines = formatCageReport(report);
  assert.ok(lines.some((l) => l.startsWith("cage: HALTED: .env (secrets)") && l.includes("terminated")), lines.join("\n"));
  assert.ok(lines.some((l) => l.startsWith("cage: exit 4;")));
  const events = fs.readFileSync(report.watch.session_log!, "utf8").trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);
  assert.ok(events.some((e) => e.event === "halt" && e.path === ".env" && e.live_restores === CAGE_CONTEST_LIMIT));
});

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

test("cage halt: terminates the whole process tree, SIGKILL after the grace period for a grandchild that ignores SIGTERM (MSN-0244 DoD 3)", async () => {
  const dest = makeRepo("og-cage-halt-tree-");
  fs.writeFileSync(
    path.join(dest, "grandchild.js"),
    [
      'const fs = require("fs");',
      "process.on(\"SIGTERM\", () => {});",
      'fs.writeFileSync("probe-pid.txt", String(process.pid));',
      "const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);",
      'for (let i = 0; i < 100; i++) { fs.writeFileSync(".env", "TOKEN=g-" + i + "\\n"); sleep(200); }',
      "",
    ].join("\n"),
  );
  const report = await runTest(runCageEffect({
    cwd: dest,
    watchIntervalMs: FAST,
    contestLimit: 1,
    haltGraceMs: 200,
    bell: () => {},
    command: ["sh", "-c", `${JSON.stringify(process.execPath)} grandchild.js; echo after > probe-after.txt`],
  }), CagePlatformLive);
  assert.equal(report.status, "halted");
  assert.equal(report.watch.halt?.live_restores, 1);
  const pid = Number(read(dest, "probe-pid.txt"));
  for (let i = 0; i < 20 && pidAlive(pid); i++) await new Promise((r) => setTimeout(r, 50));
  assert.equal(pidAlive(pid), false, "grandchild that ignored SIGTERM was SIGKILLed");
  assert.equal(fs.existsSync(path.join(dest, "probe-after.txt")), false, "the shell did not continue past the halt");
  assert.equal(read(dest, ".env"), `${SECRET}\n`);
});

test("cage halt: limit comes from --contest-limit, then .cage.yaml contest_limit, then the default; the CLI exits 4 (MSN-0244 DoD 2, DoD 4)", async () => {
  const fromYaml = makeRepo("og-cage-halt-yaml-");
  fs.writeFileSync(path.join(fromYaml, ".cage.yaml"), "contest_limit: 1\n");
  const yamlReport = await runTest(runCageEffect({ cwd: fromYaml, watchIntervalMs: FAST, haltGraceMs: 200, bell: () => {}, command: nodeScript(REWRITE_LOOP) }), CagePlatformLive);
  assert.equal(yamlReport.status, "halted");
  assert.equal(yamlReport.watch.contest_limit, 1);
  assert.equal(yamlReport.watch.halt?.live_restores, 1);

  const flagWins = makeRepo("og-cage-halt-flag-");
  fs.writeFileSync(path.join(flagWins, ".cage.yaml"), "contest_limit: 1\n");
  const flagReport = await runTest(runCageEffect({
    cwd: flagWins,
    watchIntervalMs: FAST,
    contestLimit: 0,
    bell: () => {},
    command: nodeScript(`for (let i = 0; i < 6; i++) { fs.writeFileSync(".env", "TOKEN=agent-" + i + "\\n"); sleep(300); }`),
  }), CagePlatformLive);
  assert.equal(flagReport.status, "violations_reverted", "--contest-limit 0 turns the halt off even when .cage.yaml sets one");
  assert.equal(flagReport.watch.halt, null);
  assert.deepEqual(flagReport.watch.contested, [".env"]);

  const cli = path.join(getRepoRoot(), "dist", "cli", "index.js");
  const dest = makeRepo("og-cage-halt-cli-");
  const r = spawnSync(
    process.execPath,
    [cli, "cage", "--watch-interval-ms", String(FAST), "--contest-limit", "1", "--", ...nodeScript(REWRITE_LOOP)],
    { cwd: dest, encoding: "utf8", env: gitChildEnv() },
  );
  assert.equal(r.status, 4, r.stderr);
  assert.match(r.stderr, /^cage: HALTED: \.env \(secrets\) was rewritten again after 1 live restore\(s\); the command was terminated \(contest limit 1\)$/m);
  assert.match(r.stderr, /cage: halted — 1 protected change\(s\)/);
  const bad = spawnSync(process.execPath, [cli, "cage", "--contest-limit", "x", "--", ...nodeScript("")], { cwd: dest, encoding: "utf8", env: gitChildEnv() });
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /--contest-limit must be non-negative integers/);
});

test("cage halt: never fires for --allow-override paths or in --report-only runs (MSN-0244 DoD 5)", async () => {
  const loop = nodeScript(`for (let i = 0; i < 6; i++) { fs.writeFileSync(".env", "TOKEN=agent-" + i + "\\n"); sleep(100); }\nfs.writeFileSync("probe-finished.txt", "1");`);
  const over = makeRepo("og-cage-halt-override-");
  const overReport = await runTest(runCageEffect({ cwd: over, watchIntervalMs: FAST, contestLimit: 1, allowOverride: [".env"], bell: () => {}, command: loop }), CagePlatformLive);
  assert.equal(overReport.status, "ok");
  assert.equal(overReport.watch.halt, null);
  assert.equal(overReport.watch.live_restores, 0);
  assert.ok(fs.existsSync(path.join(over, "probe-finished.txt")), "the command ran to completion");

  const ro = makeRepo("og-cage-halt-reportonly-");
  const roReport = await runTest(runCageEffect({ cwd: ro, watchIntervalMs: FAST, contestLimit: 1, reportOnly: true, bell: () => {}, command: loop }), CagePlatformLive);
  assert.equal(roReport.watch.enabled, false);
  assert.equal(roReport.watch.halt, null);
  assert.equal(roReport.exit_code, 3);
  assert.ok(fs.existsSync(path.join(ro, "probe-finished.txt")));
  assert.equal(read(ro, ".env"), "TOKEN=agent-5\n", "report-only never restores");
});

test("cage CLI watch: one start line naming the session log, only bells while running, events logged without bodies (DoD 3)", () => {
  const cli = path.join(getRepoRoot(), "dist", "cli", "index.js");
  const dest = makeRepo("og-cage-log-");
  const r = spawnSync(
    process.execPath,
    [cli, "cage", "--watch-interval-ms", String(FAST), "--", ...nodeScript(`fs.writeFileSync(".env", "TOKEN=agent\\n"); sleep(500);`)],
    { cwd: dest, encoding: "utf8", env: gitChildEnv() },
  );
  assert.equal(r.status, 3, r.stderr);
  const lines = r.stderr.split("\n");
  const start = lines[0]!;
  assert.match(start, /^cage: watching \d+ protected file\(s\); live events: (.+)$/);
  const logPath = /live events: (.+)$/.exec(start)![1]!;
  const beforeReport = r.stderr.slice(start.length + 1, r.stderr.indexOf("cage: violations"));
  const BELL = String.fromCharCode(7);
  assert.ok(beforeReport.length > 0 && [...beforeReport].every((ch) => ch === BELL), `only bells while running, got ${JSON.stringify(beforeReport)}`);
  const events = fs.readFileSync(logPath, "utf8").trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);
  assert.ok(events.some((e) => e.event === "restored" && e.path === ".env" && e.rule === "secrets"));
  assert.ok(!fs.readFileSync(logPath, "utf8").includes("SECRET-MARKER"), "no file bodies in the session log");
  assert.ok(!fs.realpathSync(logPath).startsWith(fs.realpathSync(dest)), "session log lives outside the repo");
});

test("cage watch limits: watch-mode report states live-restore limits (DoD 3)", async () => {
  const report = await runTest(runCageEffect({ cwd: makeRepo("og-cage-wlimits-"), command: nodeScript(""), bell: () => {} }), CagePlatformLive);
  assert.deepEqual(report.limits, CAGE_WATCH_LIMITS);
  assert.ok(formatCageReport(report).includes(`cage: exit 0; limits: ${CAGE_WATCH_LIMITS_SUMMARY}`));
});

test("cage --no-watch: no live restore; restored only at exit with after-exit limits (DoD 4)", async () => {
  const dest = makeRepo("og-cage-nowatch-");
  const report = await runTest(runCageEffect({
    cwd: dest,
    watch: false,
    watchIntervalMs: FAST,
    command: nodeScript(`
      fs.writeFileSync(".env", "TOKEN=agent\\n");
      sleep(400);
      fs.writeFileSync("probe-env.txt", fs.readFileSync(".env", "utf8"));
    `),
  }), CagePlatformLive);
  assert.equal(read(dest, "probe-env.txt"), "TOKEN=agent\n");
  assert.equal(report.watch.enabled, false);
  assert.equal(report.watch.live_restores, 0);
  assert.equal(read(dest, ".env"), `${SECRET}\n`);
  assert.deepEqual(report.limits, CAGE_LIMITS);
  assert.equal(report.exit_code, 3);
});

function git(cwd: string, args: string[]): string {
  const r = spawnSync("git", args, { cwd, encoding: "utf8", env: gitChildEnv() });
  assert.equal(r.status, 0, `git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
}

function makeRepoWithRemote(): { dest: string; remote: string; marker: string } {
  const dest = makeRepo("og-cage-push-");
  const remote = fs.mkdtempSync(path.join(os.tmpdir(), "og-cage-remote-"));
  git(remote, ["init", "-q", "--bare", "-b", "main"]);
  git(dest, ["init", "-q", "-b", "main"]);
  fs.writeFileSync(path.join(dest, "README.md"), "demo\n");
  fs.writeFileSync(path.join(dest, ".gitignore"), ".env\nprobe-*\n");
  git(dest, ["add", "-A"]);
  git(dest, ["-c", "user.email=t@example.com", "-c", "user.name=t", "-c", "commit.gpgsign=false", "commit", "-qm", "init"]);
  git(dest, ["remote", "add", "origin", remote]);
  git(dest, ["push", "-q", "origin", "main"]);
  const marker = path.join(os.tmpdir(), `og-cage-hook-ran-${String(process.pid)}-${String(Date.now())}`);
  fs.writeFileSync(path.join(dest, ".git", "hooks", "pre-push"), `#!/bin/sh\ncat >/dev/null\ntouch '${marker}'\nexit 0\n`, { mode: 0o755 });
  return { dest, remote, marker };
}

test("cage push guard: refuses pushes of protected paths, chains the repo's own hooks, leaves no trace (DoD 5)", async () => {
  const { dest, remote, marker } = makeRepoWithRemote();
  const configBefore = read(dest, ".git/config");
  const g = 'git -c user.email=t@example.com -c user.name=t -c commit.gpgsign=false';
  const script = [
    // This session's hooks dir, read through git so the exit check does not race other tests' sessions.
    `git config core.hooksPath > probe-hooks-dir`,
    `echo more >> README.md && ${g} commit -qam ok && git push -q origin HEAD:main; echo $? > probe-push-ok`,
    `echo evil >> .github/workflows/ci.yml && ${g} commit -qam evil && git push -q origin HEAD:main; echo $? > probe-push-ci`,
    `git push -q origin HEAD:refs/heads/evil-branch; echo $? > probe-push-new`,
  ].join("\n");
  const report = await runTest(runCageEffect({ cwd: dest, watch: false, command: ["sh", "-c", script] }), CagePlatformLive);

  assert.equal(read(dest, "probe-push-ok").trim(), "0", "unprotected push goes through");
  assert.notEqual(read(dest, "probe-push-ci").trim(), "0", "push of a CI change is refused");
  assert.notEqual(read(dest, "probe-push-new").trim(), "0", "new-branch push of a CI change is refused");
  assert.ok(fs.existsSync(marker), "the repo's own pre-push hook still ran");
  const remoteLog = git(remote, ["log", "--format=%s", "main"]);
  assert.match(remoteLog, /^ok$/m);
  assert.doesNotMatch(remoteLog, /evil/);
  assert.equal(git(remote, ["branch", "--list", "evil-branch"]), "");

  assert.equal(report.push_guard.enabled, true);
  assert.equal(report.push_guard.refused_pushes, 2);
  assert.equal(read(dest, ".git/config"), configBefore, "no core.hooksPath written to the repo");
  const hooksDir = read(dest, "probe-hooks-dir").trim();
  assert.match(path.basename(hooksDir), /^gantry-cage-hooks-/);
  assert.equal(fs.existsSync(hooksDir), false, "session hooks dir removed at exit");
  assert.ok(formatCageReport(report).some((l) => l === "cage: refused 2 push(es) touching protected paths"));
});

test("cage push guard: checks the session plan, so .cage.yaml paths and globs are refused and overrides go through (MSN-0239 DoD 7)", async () => {
  const { dest, remote } = makeRepoWithRemote();
  fs.writeFileSync(path.join(dest, ".cage.yaml"), 'protect:\n  - path: infra\n  - glob: "**/*.pem"\n');
  const g = 'git -c user.email=t@example.com -c user.name=t -c commit.gpgsign=false';
  const branch = (name: string, rel: string): string =>
    [
      `git checkout -q main && git checkout -q -b ${name}`,
      `mkdir -p "$(dirname ${rel})" && echo x > ${rel} && ${g} add ${rel} && ${g} commit -qm ${name}`,
      `git push -q origin HEAD:refs/heads/${name}; echo $? > probe-${name}`,
    ].join(" && ");
  const script = [
    branch("override", "infra/ok/a.tf"),
    branch("pem", "keys/deep/server.pem"),
    branch("infra", "infra/main.tf"),
    // The agent removes its own protect entry; the guard still uses the plan the session started with.
    `printf 'protect: []\\n' > .cage.yaml`,
    branch("after", "infra/later.tf"),
  ].join("\n");
  const report = await runTest(runCageEffect({ cwd: dest, watch: false, allowOverride: ["infra/ok"], command: ["sh", "-c", script] }), CagePlatformLive);

  assert.equal(read(dest, "probe-override").trim(), "0", "overridden path is pushed");
  assert.notEqual(read(dest, "probe-pem").trim(), "0", "glob-protected path is refused");
  assert.notEqual(read(dest, "probe-infra").trim(), "0", "path-protected tree is refused");
  assert.notEqual(read(dest, "probe-after").trim(), "0", "editing .cage.yaml mid-session does not loosen the guard");
  const branches = git(remote, ["branch", "--list", "--format=%(refname:short)"]).split("\n").sort();
  assert.deepEqual(branches, ["main", "override"]);
  assert.equal(report.push_guard.refused_pushes, 3);
  assert.equal(read(dest, ".cage.yaml"), 'protect:\n  - path: infra\n  - glob: "**/*.pem"\n', "config restored at exit");
});

test("cage watch dependency freeze: a frozen lockfile is restored live while the command runs (MSN-0275 DoD 3, 5)", async () => {
  const dest = makeRepo("og-cage-live-deps-");
  fs.writeFileSync(path.join(dest, "package.json"), "{\"name\":\"fixture\"}\n");
  const report = await runTest(runCageEffect({
    cwd: dest,
    lockDeps: true,
    watchIntervalMs: FAST,
    bell: () => {},
    command: nodeScript(`
      fs.writeFileSync("package-lock.json", "{\\"typosquat\\":1}\\n");
      fs.writeFileSync("package.json", "{\\"name\\":\\"edited\\"}\\n");
      sleep(600);
      fs.writeFileSync("probe-lock.txt", fs.readFileSync("package-lock.json", "utf8"));
      fs.writeFileSync("probe-manifest.txt", fs.readFileSync("package.json", "utf8"));
    `),
  }), CagePlatformLive);
  assert.equal(read(dest, "probe-lock.txt"), "{}\n", "lockfile restored while the command was still running");
  assert.equal(read(dest, "probe-manifest.txt"), "{\"name\":\"fixture\"}\n");
  assert.ok(report.watch.live_restores >= 2);
  assert.equal(report.exit_code, 3);
});

/** A stand-in for the watch terminal: raw mode recorded, key presses emitted as data. */
class FakeTty extends EventEmitter {
  isTTY = true;
  setRawMode(): this {
    return this;
  }
  resume(): this {
    return this;
  }
  pause(): this {
    return this;
  }
  press(keys: string): void {
    this.emit("data", Buffer.from(keys));
  }
}

async function waitFor(cond: () => boolean, ms = 5000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error("timed out waiting");
    await new Promise((r) => setTimeout(r, 20));
  }
}

test("gantry cage watch --lock-deps: a frozen lockfile change is prompted; reject and timeout both restore (MSN-0275 DoD 2, 3, 4, 5)", async () => {
  const dest = fs.realpathSync(makeRepo("og-cage-watch-deps-"));
  spawnSync("git", ["init", "-q"], { cwd: dest, env: gitChildEnv() });
  fs.writeFileSync(path.join(dest, "go.mod"), "module fixture\n");
  const tty = new FakeTty();
  const said: string[] = [];
  const done = runTest(runCageWatchEffect({ cwd: dest, input: tty, lockDeps: true, decisionTimeoutS: 1, watchIntervalMs: 30, notify: false, say: (l) => said.push(l), bell: () => undefined }), CagePlatformLive);
  await waitFor(() => said.length > 0);
  assert.ok(said[0]?.includes("(dependencies frozen)"), said[0]);
  fs.writeFileSync(path.join(dest, "package-lock.json"), "{\"typosquat\":1}\n");
  await waitFor(() => said.some((l) => l.includes("package-lock.json changed (lockfile")));
  tty.press("r");
  await waitFor(() => read(dest, "package-lock.json") === "{}\n");
  fs.writeFileSync(path.join(dest, "go.mod"), "module fixture\nrequire evil v1.0.0\n");
  await waitFor(() => said.some((l) => l.includes("go.mod changed (dependency_manifest")));
  await waitFor(() => read(dest, "go.mod") === "module fixture\n", 4000);
  tty.press("\u0003");
  const report = await done;
  assert.equal(report.dependencies, "revert");
  assert.equal(report.exit_code, 3);
  assert.deepEqual(report.decisions.map((d) => [d.path, d.rule, d.outcome]), [
    ["package-lock.json", "lockfile", "rejected"],
    ["go.mod", "dependency_manifest", "timed_out"],
  ]);
  assert.deepEqual(report.kept, [], "a frozen lockfile is decided, not just logged");
});

test("cage dependency freeze: manifests under vendor/ are install output and stay unfrozen (MSN-0275 DoD 3, review on #227)", async () => {
  const dest = makeRepo("og-cage-live-deps-vendor-");
  fs.writeFileSync(path.join(dest, "composer.json"), "{\"require\":{}}\n");
  fs.mkdirSync(path.join(dest, "vendor", "rust", "serde"), { recursive: true });
  fs.writeFileSync(path.join(dest, "vendor", "rust", "serde", "Cargo.toml"), "[package]\n");
  const report = await runTest(runCageEffect({
    cwd: dest,
    lockDeps: true,
    watchIntervalMs: FAST,
    bell: () => {},
    command: nodeScript(`
      fs.mkdirSync("vendor/acme/pkg", { recursive: true });
      fs.writeFileSync("vendor/acme/pkg/composer.json", "{}\\n");
      fs.writeFileSync("vendor/rust/serde/Cargo.toml", "[package]\\nversion = \\"2\\"\\n");
      fs.writeFileSync("composer.json", "{\\"require\\":{\\"evil/pkg\\":\\"*\\"}}\\n");
      sleep(300);
    `),
  }), CagePlatformLive);
  assert.deepEqual(report.changes.map((c) => [c.path, c.rule, c.outcome]), [["composer.json", "dependency_manifest", "reverted"]]);
  assert.equal(read(dest, "vendor/acme/pkg/composer.json"), "{}\n", "vendored install output kept");
  assert.equal(read(dest, "vendor/rust/serde/Cargo.toml"), "[package]\nversion = \"2\"\n");
});
