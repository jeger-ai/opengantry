#!/usr/bin/env node
// MSN-0413 (#400 S1.2b, A1.5): fail when a cold start is slower than its owner-signed ratio to the published 4.1.0
// packages (ADR-0064, Signed budgets). CI runs it on Node 24; locally `npm run check:cold-start` (after npm run build).
//
//   node scripts/cold-start-check.mjs [--runs N] [--adr <file>] [--reference <dir>] [--current <dir>]
//
// The reference is @jeger-ai/opengantry, -cage and -verify at 4.1.0, installed into a temp dir with --ignore-scripts
// (or the folder in --reference / COLD_START_REFERENCE, which holds node_modules/@jeger-ai/…). The current side is this
// checkout's build (or --current, a folder laid out like the reference). Both run in this process's environment
// without GIT_* and GANTRY_*, interleaved after one warm-up each; the median of N runs (default 20) is compared. Every
// run must exit 0 and print its expected output, so a timing never comes from an error path.
import { execFileSync, spawnSync } from "node:child_process";
import console from "node:console";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";
import { option, readSignedBudgets, repoRoot } from "./signed-budgets.mjs";

export const REFERENCE_VERSION = "4.1.0";
const COLD_IDS = ["cold.version", "cold.hook", "cold.cage-help", "cold.verify-import"];
const npm = process.platform === "win32" ? "npm.cmd" : "npm";

/** Entry files of a side: the published package layout under `<dir>/node_modules/@jeger-ai/`, or this checkout. */
function entries(dir) {
  if (dir === null) {
    return {
      cli: path.join(repoRoot, "dist", "cli", "index.js"),
      cage: path.join(repoRoot, "packages", "opengantry-cage", "dist", "cli", "index.js"),
      verify: path.join(repoRoot, "packages", "opengantry-verify", "dist", "index.js"),
    };
  }
  const scope = path.join(dir, "node_modules", "@jeger-ai");
  return {
    cli: path.join(scope, "opengantry", "dist", "cli", "index.js"),
    cage: path.join(scope, "opengantry-cage", "dist", "cli", "index.js"),
    verify: path.join(scope, "opengantry-verify", "dist", "index.js"),
  };
}

function installReference() {
  const dir = mkdtempSync(path.join(os.tmpdir(), `gantry-cold-start-${REFERENCE_VERSION}-`));
  writeFileSync(path.join(dir, "package.json"), '{"private":true}\n');
  const pkgs = ["opengantry", "opengantry-cage", "opengantry-verify"].map((p) => `@jeger-ai/${p}@${REFERENCE_VERSION}`);
  execFileSync(npm, ["install", "--ignore-scripts", "--no-audit", "--no-fund", "--no-save", "--no-package-lock", ...pkgs], { cwd: dir, stdio: ["ignore", "ignore", "inherit"] });
  return dir;
}

function cleanEnv() {
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (k.startsWith("GIT_") || k.startsWith("GANTRY_")) delete env[k];
  return env;
}

/** A temp git repo with one commit and no mission: the plain pre-commit hook path. */
function hookRepo(env) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "gantry-cold-start-hook-"));
  const git = (...args) => execFileSync("git", args, { cwd: dir, env, stdio: "pipe" });
  git("init", "-q");
  git("config", "user.email", "probe@example.invalid");
  git("config", "user.name", "probe");
  git("config", "commit.gpgsign", "false");
  writeFileSync(path.join(dir, "README.md"), "probe\n");
  git("add", "README.md");
  git("commit", "-q", "-m", "init");
  return dir;
}

function median(xs) {
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

function timeOnce(label, c) {
  const t0 = process.hrtime.bigint();
  const r = spawnSync(process.execPath, c.argv, { encoding: "utf8", cwd: c.cwd, env: c.env });
  const ms = Number(process.hrtime.bigint() - t0) / 1e6;
  if (r.error) throw r.error;
  if (r.status !== 0) throw new Error(`${label}: node ${c.argv.join(" ")} exited ${String(r.status)}, expected 0\n${r.stderr}`);
  if (c.expect && !c.expect.test(r.stdout + r.stderr)) throw new Error(`${label}: node ${c.argv.join(" ")} output does not match ${c.expect}:\n${r.stdout}${r.stderr}`);
  return ms;
}

function timePair(id, reference, current, runs) {
  const sides = { reference, current };
  const samples = { reference: [], current: [] };
  for (const [k, c] of Object.entries(sides)) timeOnce(`${id} (${k})`, c);
  for (let i = 0; i < runs; i++) for (const [k, c] of Object.entries(sides)) samples[k].push(timeOnce(`${id} (${k})`, c));
  return { reference: median(samples.reference), current: median(samples.current) };
}

function cases(side, env, repo) {
  // Built by concatenation: the contract import scan reads a template literal around import( as a dynamic import.
  const importArgv = ["--input-type=module", "-e", "import " + JSON.stringify(pathToFileURL(side.verify).href) + ";"];
  return {
    "cold.version": { argv: [side.cli, "--version"], env, expect: /^\d+\.\d+\.\d+/ },
    // src/cli/commands/hook.ts prints this line when no mission is pinned (no GANTRY_MISSION*, no pin file).
    "cold.hook": { argv: [side.cli, "hook", "pre-commit"], env, cwd: repo, expect: /pre-commit: no pinned mission — skipping TMVC guard/ },
    "cold.cage-help": { argv: [side.cage, "--help"], env, expect: /gantry-cage/ },
    "cold.verify-import": { argv: importArgv, env },
  };
}

function main(argv) {
  const runsArg = option(argv, "--runs");
  const runs = runsArg === undefined ? 20 : Number(runsArg);
  if (!Number.isInteger(runs) || runs < 1) throw new Error("--runs takes a positive integer");
  const signed = readSignedBudgets(COLD_IDS, option(argv, "--adr"));
  const given = option(argv, "--reference") ?? process.env.COLD_START_REFERENCE;
  const currentDir = option(argv, "--current") ?? null;
  const refDir = given ?? installReference();
  const env = cleanEnv();
  const repo = hookRepo(env);
  try {
    const ref = entries(refDir);
    const cur = entries(currentDir);
    for (const f of [...Object.values(ref), ...Object.values(cur)]) if (!existsSync(f)) throw new Error(`missing ${f}${currentDir === null && f.startsWith(repoRoot) ? " (run npm run build)" : ""}`);
    const refCases = cases(ref, env, repo);
    const curCases = cases(cur, env, repo);
    let failed = 0;
    for (const id of COLD_IDS) {
      const { what, limit } = signed.rows.get(id);
      const t = timePair(id, refCases[id], curCases[id], runs);
      const ratio = t.current / t.reference;
      const ok = ratio <= limit;
      if (!ok) failed++;
      console[ok ? "log" : "error"](
        `cold-start: ${id} ${t.current.toFixed(1)} ms / ${REFERENCE_VERSION} ${t.reference.toFixed(1)} ms = ${ratio.toFixed(2)}× ${ok ? "<=" : ">"} ${limit}× (${what})${ok ? "" : " — over the signed budget"}`,
      );
    }
    if (failed > 0) {
      console.error(`cold-start: ${failed} cold start(s) over the ratios the owner signed on ${signed.signedOn} (ADR-0064, Signed budgets; median of ${runs}).`);
      return 1;
    }
    console.log(`cold-start: OK (median of ${runs}, budgets signed ${signed.signedOn})`);
    return 0;
  } finally {
    rmSync(repo, { recursive: true, force: true });
    if (given === undefined) rmSync(refDir, { recursive: true, force: true });
  }
}

try {
  process.exitCode = main(process.argv.slice(2));
} catch (e) {
  console.error(`cold-start: ${e instanceof Error ? e.message : String(e)}`);
  process.exitCode = 1;
}
