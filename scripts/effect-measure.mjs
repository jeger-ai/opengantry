#!/usr/bin/env node
// MSN-0411 (#400 S1.2, A1.4): measure bundle sizes and cold start before and after Effect, and propose budgets.
//
//   node scripts/effect-measure.mjs [--runs N]   measure everything and print the table
//   node scripts/effect-measure.mjs --write-adr  measure and write the table into ADR-0064's Budgets section
//   node scripts/effect-measure.mjs --check-sizes rebuild the size rows only; exit 1 if the ADR's rows differ
//
// "Before" is today's shipped code; "after" is the probe build of scripts/bundle-net-check.mjs (effect inlined, plus the
// Effect usage under test/effect-compat/bundle/). The main CLI is not bundled, so its "after" preloads the Effect modules
// it will use (`node --import test/effect-compat/cli-preload.mjs`). Sizes are deterministic and checked; timings vary by
// machine and are only recorded. Proposed budgets: sizes ceil(after × 1.10) bytes, cold start ceil(median after × 1.25) ms.
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";
import { gzipSync } from "node:zlib";
import { SIZE_CAP_BYTES } from "../packages/opengantry-cage/tests/helpers.mjs";
import { checkBundle, linkNodeModules, repoRoot } from "./bundle-net-check.mjs";

const ADR = path.join(repoRoot, ".gitagent", "out-of-scope", "ADR-0064-effect-migration.md");
const BEGIN = "<!-- effect-measure:begin -->";
const END = "<!-- effect-measure:end -->";
const SIZE_FACTOR = 1.1;
const TIME_FACTOR = 1.25;
const npm = process.platform === "win32" ? "npm.cmd" : "npm";

const fmt = (n) => n.toLocaleString("en-US");
const gzipBytes = (file) => gzipSync(readFileSync(file), { level: 9 }).length;

function totals(result) {
  let raw = 0;
  let gzip = 0;
  for (const o of result.outputs) {
    raw += o.bytes;
    gzip += gzipBytes(o.abs);
  }
  return { raw, gzip };
}

function cageUnpackedSize() {
  const out = execFileSync(npm, ["pack", "--dry-run", "--json"], {
    cwd: path.join(repoRoot, "packages", "opengantry-cage"),
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  });
  return JSON.parse(out)[0].unpackedSize;
}

/** Build the four bundles (kept in temp dirs for the timings); the caller removes them. */
async function buildAll() {
  const built = {};
  for (const name of ["cage", "verify"]) {
    for (const probe of [false, true]) {
      const r = await checkBundle(name, { probe, keep: true });
      built[`${name}:${probe ? "after" : "before"}`] = r;
      if (r.problems.length > 0) throw new Error(`bundle-net-check ${name}${probe ? " (probe)" : ""} failed:\n${r.problems.join("\n")}`);
    }
  }
  return built;
}

const nodeMajor = () => Number(process.versions.node.split(".")[0]);
/** gzip rows depend on Node's bundled zlib; --check-sizes compares them only on the Node major recorded in the table. */
const GZIP_LABEL = "gzip -9";
const NODE_MAJOR_RE = /gzip rows measured on Node major (\d+)/;

/** Size rows as table lines. */
function sizeRows(built) {
  const rows = [];
  for (const [name, label] of [
    ["cage", "cage bundle (`opengantry-cage.js`)"],
    ["verify", "verify bundle (all `.js` outputs: `index.js`, `cli.js`, chunks)"],
  ]) {
    const before = totals(built[`${name}:before`]);
    const after = totals(built[`${name}:after`]);
    rows.push([`${label}, raw`, before.raw, after.raw]);
    rows.push([`${label}, ${GZIP_LABEL}`, before.gzip, after.gzip]);
  }
  const unpacked = cageUnpackedSize();
  const estimate = unpacked - totals(built["cage:before"]).raw + totals(built["cage:after"]).raw;
  rows.push([`cage package, npm pack unpacked size (after: estimate; cap ${fmt(SIZE_CAP_BYTES)})`, unpacked, estimate]);
  return rows.map(([label, before, after]) => {
    const budget = Math.ceil(after * SIZE_FACTOR);
    return `| ${label} | ${fmt(before)} | ${fmt(after)} | ${fmt(budget)} |`;
  });
}

function median(xs) {
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

function timeOnce(argv, opts) {
  const t0 = process.hrtime.bigint();
  const r = spawnSync(process.execPath, argv, { encoding: "utf8", ...opts });
  const ms = Number(process.hrtime.bigint() - t0) / 1e6;
  if (r.error) throw r.error;
  return { ms, status: r.status, stdout: r.stdout, stderr: r.stderr };
}

/**
 * Median of `runs` timings for before and after, interleaved, after one warm-up each. Every run must exit 0, and
 * `c.expect(stdout + stderr)` (when given) must hold, so a timing never comes from a different code path.
 */
function timePair(before, after, runs) {
  const samples = { before: [], after: [] };
  const run = (k, c) => {
    const r = timeOnce(c.argv, c.opts);
    if (r.status !== 0) throw new Error(`${k}: node ${c.argv.join(" ")} exited ${r.status}, expected 0\n${r.stderr}`);
    if (c.expect && !c.expect.test(r.stdout + r.stderr)) throw new Error(`${k}: node ${c.argv.join(" ")} output does not match ${c.expect}:\n${r.stdout}${r.stderr}`);
    return r.ms;
  };
  for (const [k, c] of Object.entries({ before, after })) run(k, c);
  for (let i = 0; i < runs; i++) {
    for (const [k, c] of Object.entries({ before, after })) samples[k].push(run(k, c));
  }
  return { before: median(samples.before), after: median(samples.after) };
}

/** The inherited env without GIT_* (a hook's GIT_DIR) and GANTRY_* (an executor shell's GANTRY_MISSION and friends). */
function cleanEnv() {
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (k.startsWith("GIT_") || k.startsWith("GANTRY_")) delete env[k];
  return env;
}

/** A temp git repo with one commit and no mission (the plain pre-commit hook path). */
function hookRepo() {
  const dir = mkdtempSync(path.join(os.tmpdir(), "effect-measure-hook-"));
  const env = cleanEnv();
  const git = (...args) => execFileSync("git", args, { cwd: dir, env, stdio: "pipe" });
  git("init", "-q");
  git("config", "user.email", "probe@example.invalid");
  git("config", "user.name", "probe");
  git("config", "commit.gpgsign", "false");
  writeFileSync(path.join(dir, "README.md"), "probe\n");
  git("add", "README.md");
  git("commit", "-q", "-m", "init");
  return { dir, env };
}

function timingRows(built, runs) {
  const cli = path.join(repoRoot, "dist", "cli", "index.js");
  const preload = ["--import", pathToFileURL(path.join(repoRoot, "test", "effect-compat", "cli-preload.mjs")).href];
  for (const r of Object.values(built)) linkNodeModules(r.outDir);
  const repo = hookRepo();
  try {
    const rows = [];
    const add = (label, t) => {
      const budget = Math.ceil(t.after * TIME_FACTOR);
      rows.push(`| ${label} | ${t.before.toFixed(1)} | ${t.after.toFixed(1)} | ${budget} |`);
    };
    const env = cleanEnv();
    const version = { opts: { env }, expect: /^\d+\.\d+\.\d+/ };
    add("`gantry --version` (after: Effect preload)", timePair({ argv: [cli, "--version"], ...version }, { argv: [...preload, cli, "--version"], ...version }, runs));
    // src/cli/commands/hook.ts prints this line when no mission is pinned (no GANTRY_MISSION*, no pin file).
    const hook = { opts: { cwd: repo.dir, env: repo.env }, expect: /pre-commit: no pinned mission — skipping TMVC guard/ };
    add(
      "`gantry hook pre-commit`, repo with one commit and no mission (after: Effect preload)",
      timePair({ argv: [cli, "hook", "pre-commit"], ...hook }, { argv: [...preload, cli, "hook", "pre-commit"], ...hook }, runs),
    );
    const cage = (k) => path.join(built[`cage:${k}`].outDir, "opengantry-cage.js");
    const help = { opts: { env }, expect: /gantry-cage/ };
    add("`gantry-cage --help` (bundle)", timePair({ argv: [cage("before"), "--help"], ...help }, { argv: [cage("after"), "--help"], ...help }, runs));
    const importArgv = (k) => [
      "--input-type=module",
      "-e",
      "import * as lib from " + JSON.stringify(pathToFileURL(path.join(built[`verify:${k}`].outDir, "index.js")).href) + ";\nif (typeof (lib.runVerifyContractEffect ?? lib.runVerifyContract) !== 'function') process.exit(9);\n",
    ];
    add("verify library import (`index.js`)", timePair({ argv: importArgv("before"), opts: { env } }, { argv: importArgv("after"), opts: { env } }, runs));
    return rows;
  } finally {
    rmSync(repo.dir, { recursive: true, force: true });
  }
}

function table(size, timing, runs) {
  const date = new Date().toISOString().slice(0, 10);
  const lines = [
    BEGIN,
    `Measured ${date} by \`node scripts/effect-measure.mjs --write-adr\` (Node ${process.version}, ${process.platform}/${process.arch}, median of ${runs} runs per timing; gzip rows measured on Node major ${nodeMajor()}). Status: **proposed — the owner signs before S1.2b.**`,
    "",
    "| Size | Before (bytes) | After (bytes) | Proposed budget (bytes) |",
    "|---|---:|---:|---:|",
    ...size,
  ];
  if (timing) {
    lines.push("", "| Cold start, wall clock including node startup; every run exits 0 | Before (ms) | After (ms) | Proposed budget (ms) |", "|---|---:|---:|---:|", ...timing);
  }
  lines.push(END);
  return lines.join("\n");
}

function recordedBlock() {
  const text = readFileSync(ADR, "utf8");
  const b = text.indexOf(BEGIN);
  const e = text.indexOf(END);
  if (b < 0 || e < b) throw new Error(`ADR-0064 has no ${BEGIN} … ${END} block`);
  return { text, b, e: e + END.length };
}

async function main(argv) {
  const runsAt = argv.indexOf("--runs");
  const runs = runsAt >= 0 ? Number(argv[runsAt + 1]) : 20;
  if (!Number.isInteger(runs) || runs < 1) throw new Error("--runs takes a positive integer");
  const built = await buildAll();
  try {
    const size = sizeRows(built);
    if (argv.includes("--check-sizes")) {
      const { text, b, e } = recordedBlock();
      const block = text.slice(b, e);
      const recorded = new Set(block.split("\n"));
      const recordedMajor = Number(NODE_MAJOR_RE.exec(block)?.[1]);
      if (!Number.isInteger(recordedMajor)) {
        console.error("effect-measure: ADR-0064's table does not record the Node major of its gzip rows; re-run --write-adr");
        return 1;
      }
      const compareGzip = recordedMajor === nodeMajor();
      if (!compareGzip) {
        console.log(`effect-measure: gzip rows were recorded on Node major ${recordedMajor}, this is ${nodeMajor()}; comparing raw sizes only`);
      }
      const stale = size.filter((row) => (compareGzip || !row.includes(GZIP_LABEL)) && !recorded.has(row));
      if (stale.length > 0) {
        console.error(`effect-measure: ${stale.length} size row(s) in ADR-0064 differ from a fresh build; expected:\n${stale.join("\n")}`);
        console.error("Re-run `node scripts/effect-measure.mjs --write-adr` (sizes changed; the owner re-signs the budgets).");
        return 1;
      }
      const checked = size.filter((row) => compareGzip || !row.includes(GZIP_LABEL)).length;
      console.log(`effect-measure: the ${checked} checked size rows in ADR-0064 match a fresh build`);
      return 0;
    }
    const block = table(size, timingRows(built, runs), runs);
    if (argv.includes("--write-adr")) {
      const { text, b, e } = recordedBlock();
      writeFileSync(ADR, text.slice(0, b) + block + text.slice(e));
      console.log("effect-measure: wrote the table into ADR-0064 (Budgets)");
    }
    console.log(block);
    return 0;
  } finally {
    for (const r of Object.values(built)) rmSync(r.outDir, { recursive: true, force: true });
  }
}

process.exitCode = await main(process.argv.slice(2));
