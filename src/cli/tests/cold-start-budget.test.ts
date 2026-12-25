import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { getRepoRoot } from "./test-git.js";

/**
 * MSN-0413 (#400 S1.2b, A1.5): the owner-signed budgets of ADR-0064 are enforced. scripts/size-budget-check.mjs runs in
 * pack:check; scripts/cold-start-check.mjs times this build against the published 4.1.0 packages. Both run here as child
 * processes, against fixture ADRs and fake package folders, so nothing is built or fetched.
 */

const ROOT = getRepoRoot();
const ADR = path.join(ROOT, ".gitagent", "out-of-scope", "ADR-0064-effect-migration.md");
const SIZE = path.join(ROOT, "scripts", "size-budget-check.mjs");
const COLD = path.join(ROOT, "scripts", "cold-start-check.mjs");
const T = { timeout: 120_000 };

const LIMITS = {
  "size.cage.raw": 1_348_724,
  "size.cage.gzip": 345_479,
  "size.verify.raw": 1_331_651,
  "size.verify.gzip": 345_002,
  "size.cage.unpacked": 1_354_194,
};

function tmp(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function run(script: string, args: string[]): { status: number | null; out: string } {
  const r = spawnSync(process.execPath, [script, ...args], { encoding: "utf8", cwd: ROOT, env: { PATH: process.env.PATH ?? "", HOME: os.tmpdir(), TMPDIR: os.tmpdir() } });
  return { status: r.status, out: r.stdout + r.stderr };
}

/** ADR-0064 with `edit` applied to its text, written to a temp file. */
function adrWith(dir: string, edit: (text: string) => string): string {
  const file = path.join(dir, "ADR.md");
  fs.writeFileSync(file, edit(fs.readFileSync(ADR, "utf8")));
  return file;
}

function measured(dir: string, over: Partial<Record<keyof typeof LIMITS, number>> = {}): string {
  const file = path.join(dir, "measured.json");
  fs.writeFileSync(file, JSON.stringify({ ...LIMITS, ...over }));
  return file;
}

test("ADR-0064 records the owner's signature, the gzip Node major and every size limit (at the limit passes)", T, () => {
  const dir = tmp("size-budget-");
  try {
    const r = run(SIZE, ["--measured", measured(dir)]);
    assert.equal(r.status, 0, r.out);
    assert.match(r.out, /size-budget: OK \(budgets signed 2026-11-28\)/);
    for (const id of Object.keys(LIMITS)) assert.match(r.out, new RegExp(`size-budget: ${id.replaceAll(".", "\\.")} `), id);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a size one byte over its signed budget fails pack:check and names the row", T, () => {
  const dir = tmp("size-budget-");
  try {
    const r = run(SIZE, ["--measured", measured(dir, { "size.cage.unpacked": LIMITS["size.cage.unpacked"] + 1 })]);
    assert.equal(r.status, 1, r.out);
    assert.match(r.out, /size\.cage\.unpacked 1,354,195 bytes > 1,354,194 .* over the signed budget/);
    assert.match(r.out, /1 size\(s\) over the budgets the owner signed on 2026-11-28/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("gzip limits apply only on the Node major the signature names", T, () => {
  const dir = tmp("size-budget-");
  try {
    const major = Number(process.versions.node.split(".")[0]);
    const adr = adrWith(dir, (s) => s.replace("gzip limits apply on Node major 24", `gzip limits apply on Node major ${String(major + 1)}`));
    const r = run(SIZE, ["--adr", adr, "--measured", measured(dir, { "size.cage.gzip": 9_999_999 })]);
    assert.equal(r.status, 0, r.out);
    assert.match(r.out, /size\.cage\.gzip 9,999,999 bytes \(not checked: gzip limits apply on Node \d+, this is \d+\)/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("an unsigned block, a missing row or a duplicated row refuses instead of passing", T, () => {
  const dir = tmp("size-budget-");
  try {
    const cases: [string, (s: string) => string, RegExp][] = [
      ["no signature", (s) => s.replace("Signed by the owner in chat on 2026-11-28", "Proposed"), /does not say "Signed by the owner … on YYYY-MM-DD"/],
      ["no gzip major", (s) => s.replace("gzip limits apply on Node major 24", "gzip limits apply"), /does not say "gzip limits apply on Node major N"/],
      ["missing row", (s) => s.replace(/^\| `size\.verify\.raw` .*\n/m, ""), /no signed budget for size\.verify\.raw/],
      ["duplicate row", (s) => s.replace(/^(\| `size\.cage\.raw` .*\n)/m, "$1$1"), /signed budget size\.cage\.raw appears twice/],
      ["no block", (s) => s.replace("<!-- budgets:signed:begin -->", ""), /has no <!-- budgets:signed:begin -->/],
      ["size row as a ratio", (s) => s.replace("| 1,348,724 bytes |", "| 1,348,724 × |"), /signed budget size\.cage\.raw must be written in bytes, not ×/],
      ["cold row in bytes", (s) => s.replace("| 2.31 × |", "| 369 bytes |"), /signed budget cold\.version must be written in × \(a ratio\), not bytes/],
      ["net row in bytes", (s) => s.replace("| 3,780 lines |", "| 3,780 bytes |"), /signed budget net\.lines must be written in lines, not bytes/],
      ["malformed net row", (s) => s.replace("| 3,780 lines |", "| about 3,780 lines |"), /signed budget row net\.lines .* is malformed/],
      ["malformed duplicate", (s) => s.replace(/^(\| `size\.cage\.raw` .*\n)/m, "$1| `size.cage.raw` | cage bundle, raw | 2,000 KiB | `pack:check` |\n"), /signed budget row size\.cage\.raw .* is malformed/],
    ];
    for (const [name, edit, expected] of cases) {
      const r = run(SIZE, ["--adr", adrWith(dir, edit), "--measured", measured(dir)]);
      assert.equal(r.status, 1, `${name}: ${r.out}`);
      assert.match(r.out, expected, name);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/** ADR-0064 with every cold-start ratio set to `ratio`: the timing tests judge the script's logic, not this machine's load. */
function coldRatios(dir: string, ratio: string): string {
  return adrWith(dir, (s) => s.replace(/^(\| `cold\.[a-z-]+` \|.*\| )[0-9.]+ × \|/gm, `$1${ratio} × |`));
}

/** A folder laid out like the published packages, whose entries wait `ms` before answering as the real ones do. */
function fakeSide(root: string, ms: number, o: { cageExit?: number; hookLine?: string; version?: string } = {}): string {
  const scope = path.join(root, "node_modules", "@jeger-ai");
  const write = (rel: string, text: string) => {
    const f = path.join(scope, rel);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, text);
  };
  const wait = `await new Promise((r) => setTimeout(r, ${String(ms)}));\n`;
  const hookLine = o.hookLine ?? "pre-commit: no pinned mission — skipping TMVC guard (advisory)";
  const pkg = JSON.stringify({ type: "module", version: o.version ?? "4.1.0" }) + "\n";
  write("opengantry/package.json", pkg);
  write("opengantry/dist/cli/index.js", `${wait}console.log(process.argv.includes("hook") ? ${JSON.stringify(hookLine)} : "4.1.0");\n`);
  write("opengantry-cage/package.json", pkg);
  write("opengantry-cage/dist/cli/index.js", `${wait}console.log("Usage: gantry-cage [options]");\nprocess.exitCode = ${String(o.cageExit ?? 0)};\n`);
  write("opengantry-verify/package.json", pkg);
  write("opengantry-verify/dist/index.js", `${wait}export const ok = true;\n`);
  return root;
}

test("cold start passes when the current build is as fast as the 4.1.0 reference", T, () => {
  const dir = tmp("cold-start-");
  try {
    const r = run(COLD, ["--runs", "3", "--adr", coldRatios(dir, "50"), "--reference", fakeSide(path.join(dir, "ref"), 60), "--current", fakeSide(path.join(dir, "cur"), 60)]);
    assert.equal(r.status, 0, r.out);
    for (const id of ["cold.version", "cold.hook", "cold.cage-help", "cold.verify-import"]) assert.match(r.out, new RegExp(`cold-start: ${id.replaceAll(".", "\\.")} .* <= `), id);
    assert.match(r.out, /cold-start: OK \(median of 3, budgets signed 2026-11-28\)/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("cold start fails above the signed ratio and names each slow row", T, () => {
  const dir = tmp("cold-start-");
  try {
    // A 1.5× bar and a 2 s delay: the current side stays over it however slowly node starts on a loaded machine.
    const r = run(COLD, ["--runs", "3", "--adr", coldRatios(dir, "1.5"), "--reference", fakeSide(path.join(dir, "ref"), 0), "--current", fakeSide(path.join(dir, "cur"), 2000)]);
    assert.equal(r.status, 1, r.out);
    assert.match(r.out, /cold-start: cold\.version .* > 1\.5× .* over the signed budget/);
    assert.match(r.out, /cold-start: cold\.verify-import .* > 1\.5× .* over the signed budget/);
    assert.match(r.out, /4 cold start\(s\) over the ratios the owner signed on 2026-11-28/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a timed run that exits non-zero or prints the wrong line fails, so no timing comes from an error path", T, () => {
  const dir = tmp("cold-start-");
  try {
    const ref = fakeSide(path.join(dir, "ref"), 0);
    const exit = run(COLD, ["--runs", "1", "--reference", ref, "--current", fakeSide(path.join(dir, "cur-exit"), 0, { cageExit: 1 })]);
    assert.equal(exit.status, 1, exit.out);
    assert.match(exit.out, /cold\.cage-help \(current\): node .* exited 1, expected 0/);
    const line = run(COLD, ["--runs", "1", "--reference", ref, "--current", fakeSide(path.join(dir, "cur-line"), 0, { hookLine: "pre-commit: TMVC guard for x.yaml" })]);
    assert.equal(line.status, 1, line.out);
    assert.match(line.out, /cold\.hook \(current\): node .* output does not match/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("cold-start-check reads the signed ratios and refuses a missing one", T, () => {
  const dir = tmp("cold-start-");
  try {
    const adr = adrWith(dir, (s) => s.replace(/^\| `cold\.hook` .*\n/m, ""));
    const r = run(COLD, ["--runs", "1", "--adr", adr, "--reference", fakeSide(path.join(dir, "ref"), 0), "--current", fakeSide(path.join(dir, "cur"), 0)]);
    assert.equal(r.status, 1, r.out);
    assert.match(r.out, /no signed budget for cold\.hook/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a reference folder whose packages are not the published 4.1.0 is refused, so a later build never stands in", T, () => {
  const dir = tmp("cold-start-");
  try {
    const r = run(COLD, ["--runs", "1", "--reference", fakeSide(path.join(dir, "ref"), 0, { version: "4.2.0" }), "--current", fakeSide(path.join(dir, "cur"), 0)]);
    assert.equal(r.status, 1, r.out);
    assert.match(r.out, /the reference @jeger-ai\/opengantry is 4\.2\.0, not 4\.1\.0/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a reference that resolves into this checkout is refused, although the checkout still says 4.1.0", T, () => {
  const dir = tmp("cold-start-");
  try {
    const ref = path.join(dir, "ref");
    fs.mkdirSync(path.join(ref, "node_modules", "@jeger-ai"), { recursive: true });
    fs.symlinkSync(ROOT, path.join(ref, "node_modules", "@jeger-ai", "opengantry"));
    const r = run(COLD, ["--runs", "1", "--reference", ref, "--current", fakeSide(path.join(dir, "cur"), 0)]);
    assert.equal(r.status, 1, r.out);
    assert.match(r.out, /the reference @jeger-ai\/opengantry resolves into this checkout/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("relative --reference and --current folders work, also for the hook run in its temp repository", T, () => {
  const dir = tmp("cold-start-");
  try {
    const ref = path.relative(ROOT, fakeSide(path.join(dir, "ref"), 0));
    const cur = path.relative(ROOT, fakeSide(path.join(dir, "cur"), 0));
    const r = run(COLD, ["--runs", "1", "--adr", coldRatios(dir, "50"), "--reference", ref, "--current", cur]);
    assert.equal(r.status, 0, r.out);
    assert.match(r.out, /cold-start: cold\.hook .* <= /);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
