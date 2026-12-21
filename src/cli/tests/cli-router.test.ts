// MSN-0475 (#400 S5.1): the router between commander and effect/cli, the effect/cli root's flags and exits, and A5.2
// (the router is the only module that loads both parsers).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { getRepoRoot } from "#git/git.js";
import { CLI_VERSION } from "../version.gen.js";
import { cliRoute } from "../router.js";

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
  ];
  for (const args of effect) assert.equal(cliRoute(args), "effect", args.join(" "));
  // An unknown or missing subcommand keeps commander's argv error until S5.7 (argv.unknown-subcommand golden).
  for (const args of [[], ["verify"], ["frobnicate"], ["--help"], ["-V"], ["--audience", "planner"], ["mission", "frobnicate"], ["mission"], ["hook", "--help"], ["planner", "nope"], ["runtime", "env"]]) {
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
