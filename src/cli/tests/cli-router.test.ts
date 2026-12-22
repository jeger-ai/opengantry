// MSN-0475 (#400 S5.1): the router between commander and effect/cli, the effect/cli root's flags and exits, and A5.2
// (the router is the only module that loads both parsers).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { getRepoRoot } from "#git/git.js";
import { CLI_VERSION } from "../version.gen.js";
import { cliRoute } from "../router.js";
import { cageBinArgv, normalizeArgv } from "../effect-cli/argv.js";

const ROOT = getRepoRoot();
const CLI = path.join(ROOT, "dist", "cli", "index.js");

function gantry(args: string[], env: NodeJS.ProcessEnv = {}, cwd = ROOT): { status: number | null; stdout: string; stderr: string } {
  const base: NodeJS.ProcessEnv = { ...process.env, NO_COLOR: "1" };
  delete base.GANTRY_AUDIENCE;
  const r = spawnSync(process.execPath, [CLI, ...args], { cwd, encoding: "utf8", env: { ...base, ...env } });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

test("router: the ported commands and a bare --version go to effect/cli; everything else stays on commander", () => {
  const effect = [
    ["doctor"], ["doctor", "--json"], ["planner", "show"], ["--audience", "planner", "doctor"], ["--audience=verifier", "planner", "set", "a@b.c"], ["--version"],
    // MSN-0476 (S5.2): hook, ci, perimeter and mission, by known subcommand.
    ["hook", "pre-commit"], ["hook", "pre-push", "origin", "git@x:y"], ["hook", "post-checkout", "a", "b", "1"], ["hook", "status"],
    ["ci", "msn-range", "--base", "x"], ["ci", "upgrade-tmp"], ["perimeter", "--ci"], ["mission", "changed", "--json"], ["mission", "pin"],
    // MSN-0477 (S5.3): verify, adapt, contract, legislate and interrogate.
    ["verify", "--mission", "m.yaml"], ["verify", "--contract"], ["adapt", "plan.md", "--from", "lights-on"], ["contract", "check"], ["legislate", "x", "--msn", "MSN-0001"], ["interrogate", "x"],
    // MSN-0478 (S5.4): runtime, context-request, init, upgrade and migrate.
    ["runtime", "exec", "--mission", "m", "--", "node"], ["runtime", "env"], ["context-request", "--reason", "r"], ["init", "--yes"], ["upgrade", "plan"], ["migrate", "manifest"],
    // MSN-0479 (S5.5): arch (with the nested cred group), policy, ledger, deps, npm, mcp, admission and the guards.
    ["arch", "check", "a.ts"], ["arch", "cred", "set", "--slot", "s"], ["policy", "status"], ["ledger", "export"], ["deps", "check"], ["npm", "ci", "--base", "x"], ["mcp", "serve"], ["admission", "serve"], ["cage-guard", "pre-push"], ["read-guard"],
    // MSN-0480 (S5.6): the cage subtree, with its own --help.
    ["cage", "--", "ls"], ["cage", "check", "--base", "x"], ["cage", "--help"], ["cage"],
  ];
  for (const args of effect) assert.equal(cliRoute(args), "effect", args.join(" "));
  // An unknown or missing subcommand keeps commander's argv error until S5.7 (argv.unknown-subcommand golden).
  for (const args of [[], ["arch", "cred"], ["arch", "cred", "nope"], ["arch", "nope"], ["admission", "--help"], ["frobnicate"], ["--help"], ["-V"], ["--audience", "planner"], ["mission", "frobnicate"], ["mission"], ["hook", "--help"], ["planner", "nope"], ["ledger", "show"]]) {
    assert.equal(cliRoute(args), "commander", args.join(" ") || "(no arguments)");
  }
});

test("A5.2: router.ts is the only module that imports both the commander program and the effect/cli root", () => {
  const files = (fs.readdirSync(path.join(ROOT, "src", "cli"), { recursive: true }) as string[]).filter((f) => f.endsWith(".ts") && !f.startsWith("tests"));
  const both = files.filter((f) => {
    const src = fs.readFileSync(path.join(ROOT, "src", "cli", f), "utf8");
    const commander = /from\s+["']commander["']|import\(\s*["']\.\/program\.js["']\)|from\s+["'][./]*program\.js["']/.test(src);
    const effectCli = /from\s+["']effect\/cli["']|effect-cli\/root\.js/.test(src);
    return commander && effectCli;
  });
  assert.deepEqual(both, ["router.ts"]);
});

test("effect/cli root: --version prints the bare semver; --wizard, --completions and --log-level are not flags (I1, ADR-0064)", () => {
  const v = gantry(["--version"]);
  assert.equal(v.status, 0);
  assert.equal(v.stdout, `${CLI_VERSION}\n`);
  for (const flag of [["--wizard"], ["--completions", "bash"], ["--log-level", "debug"]]) {
    const r = gantry(["doctor", ...flag]);
    assert.equal(r.status, 2, flag[0]);
    assert.equal(r.stdout, "", "a usage error leaves stdout empty");
    assert.match(r.stderr, new RegExp(`Unrecognized flag: ${flag[0]}`));
  }
});

test("effect/cli root: a usage error exits 2 on stderr only (I8); --help lists the command", () => {
  const bogus = gantry(["doctor", "--json", "--bogus"]);
  assert.equal(bogus.status, 2);
  assert.equal(bogus.stdout, "");
  assert.match(bogus.stderr, /Unrecognized flag: --bogus/);
  assert.match(bogus.stderr, /Run gantry doctor --help for usage\./);
  const missing = gantry(["planner", "set"]);
  assert.equal(missing.status, 2);
  assert.match(missing.stderr, /Missing required argument: emails/);
  // A group's own --help is commander's until S5.7 (no known subcommand follows); a subcommand's is effect/cli's.
  const help = gantry(["mission", "changed", "--help"]);
  assert.equal(help.status, 0);
  assert.match(help.stdout, /USAGE[\s\S]*gantry mission changed[\s\S]*--base-ref/);
});

test("effect/cli root: --audience anywhere, then GANTRY_AUDIENCE; an invalid --audience exits 2 as before", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "og-router-"));
  const invalid = gantry(["--audience", "nope", "doctor"]);
  assert.equal(invalid.status, 2);
  assert.equal(invalid.stderr, 'gantry: invalid --audience "nope" (expected executor|planner|verifier|platform)\n');
  // Outside a repository doctor fails; the platform audience gets the next-step section, the verifier none.
  const plain = gantry(["doctor"], {}, dir);
  assert.equal(plain.status, 1);
  assert.match(plain.stdout + plain.stderr, /fail: gantry: not inside a git repository/);
  const flag = gantry(["doctor", "--audience", "verifier"], { GANTRY_AUDIENCE: "platform" }, dir);
  const env = gantry(["doctor"], { GANTRY_AUDIENCE: "verifier" }, dir);
  assert.equal(flag.status, 1);
  assert.deepEqual([flag.stdout, flag.stderr], [env.stdout, env.stderr], "--audience wins over GANTRY_AUDIENCE");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("argv: commander's value forms become effect/cli's, per command (MSN-0477, owner decision)", () => {
  assert.deepEqual(normalizeArgv(["verify", "--contract", "gate.json", "--out", "r.json", "--sign", "keyless"]), ["verify", "--contract=gate.json", "--out", "r.json", "--sign=keyless"]);
  assert.deepEqual(normalizeArgv(["verify", "--contract", "--sign", "--json"]), ["verify", "--contract", "--sign", "--json"], "a bare optional value stays bare");
  assert.deepEqual(normalizeArgv(["--audience", "planner", "legislate", "intent", "--msn", "MSN-0001", "--path", "a", "b", "--yes"]), ["--audience", "planner", "legislate", "intent", "--msn", "MSN-0001", "--path", "a", "--path", "b", "--yes"]);
  assert.deepEqual(normalizeArgv(["contract", "check", "--file", "a.ts", "b.ts"]), ["contract", "check", "--file", "a.ts", "--file", "b.ts"]);
  assert.deepEqual(normalizeArgv(["context-request", "--reason", "r", "--path", "a", "b", "--proposed", "c"]), ["context-request", "--reason", "r", "--path", "a", "--path", "b", "--proposed", "c"]);
  assert.deepEqual(normalizeArgv(["mission", "validate", "--file", "a", "b"]), ["mission", "validate", "--file", "a", "b"], "other commands are untouched");
  assert.deepEqual(normalizeArgv(["legislate", "--path", "a", "--", "b"]), ["legislate", "--path", "a", "--", "b"], "nothing after -- is rewritten");
});

test("verify: the F20 flags with no caller are gone (exit 2); the kept ones parse (MSN-0477, owner decision)", () => {
  for (const flag of [["--require-interrogation"], ["--commit", "HEAD"], ["--cwd", "."]]) {
    const r = gantry(["verify", ...flag]);
    assert.equal(r.status, 2, flag[0]);
    assert.match(r.stderr, new RegExp(`Unrecognized flag: ${flag[0]}`));
  }
  const help = gantry(["verify", "--help"]);
  assert.equal(help.status, 0);
  for (const kept of ["--fuzzy-trace", "--strict-trace", "--scan-depth", "--audit-commit", "--non-interactive", "--worktree", "--quick", "--baseline", "--baseline-file", "--certificate-oidc-issuer", "--json-out", "--contract", "--sign"]) {
    assert.match(help.stdout, new RegExp(`${kept}\\b`), kept);
  }
});

test("runtime exec and init: the F20 flags with no caller are gone (exit 2) (MSN-0478, owner decision)", () => {
  for (const args of [["runtime", "exec", "--mission", "m", "--cwd", ".", "--", "true"], ["runtime", "exec", "--mission", "m", "--executor-log", "x", "--", "true"], ["runtime", "exec", "--mission", "m", "--append", "--", "true"], ["init", "--docs-path", "x"], ["init", "--arch-source", "file"], ["init", "--arch-location", "x"]]) {
    const r = gantry(args);
    assert.equal(r.status, 2, args.join(" "));
    assert.match(r.stderr, /Unrecognized flag/, args.join(" "));
  }
});

test("runMain and ownSignals: a signal that comes while the program blocks the event loop still ends the process (MSN-0479)", async () => {
  // As `mcp serve` does while it loads: block, then end (or take the signals back) with the process still alive.
  const script = (program: string): string => `
    import { Effect, Runtime } from "effect";
    import { ownSignals, runMain } from ${JSON.stringify(path.join(ROOT, "dist", "packages", "git", "src", "cli-platform.js"))};
    const block = Effect.sync(() => { setInterval(() => {}, 1000); process.stdout.write("blocking\\n"); const end = Date.now() + 1500; while (Date.now() < end); });
    runMain(${program}, { disableErrorReporting: true, teardown: Runtime.defaultTeardown });`;
  const ending = (program: string, signal: NodeJS.Signals): Promise<NodeJS.Signals | "alive" | null> =>
    new Promise((resolve) => {
      const child = spawn(process.execPath, ["--input-type=module", "-e", script(program)], { cwd: ROOT, stdio: ["ignore", "pipe", "inherit"] });
      let timer: NodeJS.Timeout | undefined;
      child.stdout.once("data", () => {
        child.kill(signal);
        timer = setTimeout(() => (resolve("alive"), child.kill("SIGKILL")), 10_000);
      });
      child.once("exit", (_code, sig) => (clearTimeout(timer), resolve(sig)));
    });
  const runs = ["block", "Effect.andThen(block, Effect.andThen(ownSignals, Effect.never))"].flatMap((p) => (["SIGINT", "SIGTERM"] as const).map((s) => [p, s] as const));
  assert.deepEqual(await Promise.all(runs.map(([p, s]) => ending(p, s))), runs.map(([, s]) => s));
});

test("cage argv: the command stands after --; --json, --lock-deps and --allow-only before a subcommand carry over; other options there are refused (MSN-0480, owner decisions)", () => {
  assert.deepEqual(normalizeArgv(["cage", "--no-watch", "--", "npm", "test", "--json"]), ["cage", "--no-watch", "--", "npm", "test", "--json"], "nothing after -- is rewritten");
  assert.deepEqual(normalizeArgv(["cage", "--allow-only", "src", "--lock-deps", "check", "--allow-only=docs", "--base", "x"]), ["cage", "check", "--allow-only", "src", "--lock-deps", "--allow-only=docs", "--base", "x"]);
  assert.deepEqual(normalizeArgv(["--audience", "planner", "cage", "--json", "watch"]), ["--audience", "planner", "cage", "watch", "--json"]);
  assert.deepEqual(cageBinArgv(["--contest-limit", "0", "--", "read-guard"]), ["--contest-limit", "0", "--", "read-guard"], "an option's value and the words after -- are no subcommand");
  const bin = path.join(ROOT, "dist", "cli", "cage-bin.js");
  for (const [file, args, expected] of [
    [CLI, ["cage", "npm", "test", "--json"], /gantry cage: put the command after --: gantry cage -- npm test --json/],
    [bin, ["--no-watch", "npm", "test"], /gantry-cage: put the command after --: gantry-cage --no-watch -- npm test/],
    [CLI, ["cage", "--no-watch", "check", "--base", "x"], /Unrecognized flag: --watch in command gantry cage check/],
    [bin, ["--frobnicate", "--", "true"], /Unrecognized flag: --frobnicate/],
    [bin, [], /Missing required argument: command/],
  ] as const) {
    const r = spawnSync(process.execPath, [file, ...args], { cwd: ROOT, encoding: "utf8" });
    assert.equal(r.status, 2, args.join(" "));
    assert.equal(r.stdout, "", args.join(" "));
    assert.match(r.stderr, expected);
  }
});
