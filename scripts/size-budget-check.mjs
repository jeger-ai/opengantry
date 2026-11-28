#!/usr/bin/env node
// MSN-0413 (#400 S1.2b, A1.5): fail when a shipped bundle or the cage package exceeds its owner-signed size budget
// (ADR-0064, Signed budgets). Run by scripts/npm-pack-check.sh after the build.
//
//   node scripts/size-budget-check.mjs [--adr <file>] [--measured <json>]
//
// It measures what ships: the cage bundle, every .js file of the verify package's dist/ (types/ excluded), each raw and
// gzip -9, and the cage package's `npm pack` unpacked size. Gzip limits apply only on the Node major the block names,
// since gzip output depends on Node's bundled zlib. `--measured` takes those numbers from a JSON file instead (tests).
import { execFileSync } from "node:child_process";
import console from "node:console";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { gzipSync } from "node:zlib";
import { BUNDLES } from "./bundle-net-check.mjs";
import { fmt, option, readSignedBudgets, repoRoot } from "./signed-budgets.mjs";

export const SIZE_IDS = ["size.cage.raw", "size.cage.gzip", "size.verify.raw", "size.verify.gzip", "size.cage.unpacked"];
const npm = process.platform === "win32" ? "npm.cmd" : "npm";

function bundleBytes(name) {
  const cfg = BUNDLES[name];
  const files = cfg.shippedFiles().map((f) => path.join(cfg.shippedDir, f));
  if (files.length === 0 || !files.every((f) => existsSync(f))) throw new Error(`no built ${name} bundle in ${path.relative(repoRoot, cfg.shippedDir)} (run npm run build)`);
  let raw = 0;
  let gzip = 0;
  for (const f of files) {
    const bytes = readFileSync(f);
    raw += bytes.length;
    gzip += gzipSync(bytes, { level: 9 }).length;
  }
  return { raw, gzip };
}

function measure() {
  const cage = bundleBytes("cage");
  const verify = bundleBytes("verify");
  const pack = execFileSync(npm, ["pack", "--dry-run", "--json"], { cwd: path.join(repoRoot, "packages", "opengantry-cage"), encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  return {
    "size.cage.raw": cage.raw,
    "size.cage.gzip": cage.gzip,
    "size.verify.raw": verify.raw,
    "size.verify.gzip": verify.gzip,
    "size.cage.unpacked": JSON.parse(pack)[0].unpackedSize,
  };
}

function main(argv) {
  const adr = option(argv, "--adr");
  const measuredFile = option(argv, "--measured");
  const signed = readSignedBudgets(SIZE_IDS, adr);
  const measured = measuredFile ? JSON.parse(readFileSync(measuredFile, "utf8")) : measure();
  const major = Number(process.versions.node.split(".")[0]);
  let failed = 0;
  for (const id of SIZE_IDS) {
    const { what, limit } = signed.rows.get(id);
    const value = measured[id];
    if (!Number.isInteger(value)) throw new Error(`no measured value for ${id}`);
    if (id.endsWith(".gzip") && major !== signed.gzipMajor) {
      console.log(`size-budget: ${id} ${fmt(value)} bytes (not checked: gzip limits apply on Node ${signed.gzipMajor}, this is ${major})`);
      continue;
    }
    const ok = value <= limit;
    if (!ok) failed++;
    console[ok ? "log" : "error"](`size-budget: ${id} ${fmt(value)} bytes ${ok ? "<=" : ">"} ${fmt(limit)} (${what})${ok ? "" : " — over the signed budget"}`);
  }
  if (failed > 0) {
    console.error(`size-budget: ${failed} size(s) over the budgets the owner signed on ${signed.signedOn} (ADR-0064, Signed budgets). Shrink the bundle, or ask the owner to re-sign.`);
    return 1;
  }
  console.log(`size-budget: OK (budgets signed ${signed.signedOn})`);
  return 0;
}

try {
  process.exitCode = main(process.argv.slice(2));
} catch (e) {
  console.error(`size-budget: ${e instanceof Error ? e.message : String(e)}`);
  process.exitCode = 1;
}
