#!/usr/bin/env node
// Net production lines per layer between a base ref and HEAD (issue #400 G2, ADR-0064).
// Usage: node scripts/arch-net-sum.mjs <base-ref> [--signed]   (after npm run build)
//   --signed: the limit is the row net.lines the owner signed in ADR-0064 (MSN-0497), not 0.
// Both commits are extracted with `git archive` into a temporary directory and counted by ratchetArchBaseline, the
// counter behind `gantry arch check --ratchet`, with HEAD's TARGET_ARCHITECTURE.yaml for both, so the numbers are the
// ones ARCH_BASELINE.json would record. The ratchet writes its baseline into the extract, which is deleted afterwards.
// Exit 0: summed lines did not rise above the limit. 1: they did. 2: missing base ref, missing build, or counting failed.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Effect } from "effect";
import { fmt, readSignedBudgets } from "./signed-budgets.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ARCH_MODULE = "dist/packages/missions/src/arch/target-architecture.js";

function git(args) {
  return execFileSync("git", args, { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function isCommit(ref) {
  try {
    git(["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
    return true;
  } catch {
    return false;
  }
}

function extract(ref, dir) {
  const tar = `${dir}.tar`;
  fs.mkdirSync(dir);
  git(["archive", "--format=tar", "-o", tar, ref]);
  execFileSync("tar", ["-xf", tar, "-C", dir], { stdio: ["ignore", "ignore", "pipe"] });
}

/** The arch module's Effects run over the live platform, as in the bins. */
const run = (m, effect) => Effect.runPromise(Effect.provide(effect, m.platform.PlatformLive));

async function countTree(m, spec, treeRoot) {
  const files = await run(m, m.arch.walkPerimeterFiles(treeRoot, spec));
  return (await run(m, m.arch.ratchetArchBaseline(spec, treeRoot, files, true))).layers;
}

const ZERO = { files: 0, lines: 0, exports: 0 };
const signed = (n) => (n > 0 ? `+${n}` : String(n));
const triple = (c) => `${c.files}/${c.lines}/${c.exports}`;

function report(baseRef, baseSha, headSha, layerIds, base, head) {
  console.log(`arch-net-sum: ${baseRef} (${baseSha.slice(0, 10)}) -> HEAD (${headSha.slice(0, 10)}); files/lines/exports`);
  console.log(`${"layer".padEnd(10)} ${"base".padEnd(18)} ${"head".padEnd(18)} delta`);
  let summed = 0;
  for (const id of layerIds) {
    const b = base[id] ?? ZERO;
    const h = head[id] ?? ZERO;
    summed += h.lines - b.lines;
    const delta = `${signed(h.files - b.files)}/${signed(h.lines - b.lines)}/${signed(h.exports - b.exports)}`;
    console.log(`${id.padEnd(10)} ${triple(b).padEnd(18)} ${triple(h).padEnd(18)} ${delta}`);
  }
  console.log(`summed lines delta: ${signed(summed)}`);
  return summed;
}

async function main(baseRef, limit, tmp) {
  if (!fs.existsSync(path.join(ROOT, ARCH_MODULE))) throw new Error(`${ARCH_MODULE} missing: run npm run build first`);
  const m = {
    arch: await import("../dist/packages/missions/src/arch/target-architecture.js"),
    platform: await import("../dist/packages/git/src/platform.js"),
  };
  const baseDir = path.join(tmp, "base");
  const headDir = path.join(tmp, "head");
  extract(baseRef, baseDir);
  extract("HEAD", headDir);
  const spec = await run(m, m.arch.loadTargetArchitecture(headDir));
  const baseline = JSON.parse(fs.readFileSync(path.join(headDir, "ARCH_BASELINE.json"), "utf8"));
  const layerIds = Object.keys(baseline.layers ?? {});
  if (layerIds.length === 0) throw new Error("ARCH_BASELINE.json at HEAD lists no layers");
  const base = await countTree(m, spec, baseDir);
  const head = await countTree(m, spec, headDir);
  const summed = report(baseRef, git(["rev-parse", `${baseRef}^{commit}`]), git(["rev-parse", "HEAD"]), layerIds, base, head);
  if (limit > 0) console.log(`signed limit (ADR-0064, net.lines): ${signed(limit)}`);
  if (summed > limit) {
    console.error(`arch-net-sum: summed production lines rose by ${fmt(summed)} against ${baseRef}, over the limit of ${fmt(limit)} (G2). Remove code, or the owner signs a new net.lines limit in ADR-0064`);
    return 1;
  }
  return 0;
}

const [baseRef, flag] = process.argv.slice(2);
let code = 2;
if (!baseRef || (flag !== undefined && flag !== "--signed")) {
  console.error("arch-net-sum: usage: node scripts/arch-net-sum.mjs <base-ref> [--signed]");
} else if (!isCommit(baseRef)) {
  console.error(`arch-net-sum: base ref ${baseRef} is not a commit here (fetch it first)`);
} else {
  let tmp = null;
  try {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "arch-net-sum-"));
    code = await main(baseRef, flag === "--signed" ? readSignedBudgets(["net.lines"]).rows.get("net.lines").limit : 0, tmp);
  } catch (e) {
    const detail = e?.stderr?.toString().trim() || (e instanceof Error ? e.message : String(e));
    console.error(`arch-net-sum: cannot count against ${baseRef}: ${detail}`);
    code = 2;
  } finally {
    if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
  }
}
process.exitCode = code;
