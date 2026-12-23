// MSN-0488 (#400 A5.10): src/cli reads and writes files, runs git and starts processes through the platform services
// only. No synchronous call, no bridge and no Effect run outside the bins' runner is left. MSN-0490 (S6.3): the packages
// have no bridge and no synchronous child process either, and run an Effect only in the files named below.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { getRepoRoot } from "./test-git.js";

const FORBIDDEN: [string, RegExp][] = [
  ["node:fs or node:child_process", /from "node:(fs|fs\/promises|child_process)"/],
  ["the synchronous git helpers", /from "#git\/git\.js"/],
  ["a bridge", /\brunBridge(Sync|Promise)\b|\bbridgePlatform\b|\bverifyBridge\b|\bmissionVerifyBridge\b/],
  ["an Effect run", /\bEffect\.run(Sync|Promise|Fork|Callback)/],
  ["a synchronous loader", /\b(loadWorkspace|loadManifest|manifestExists|loadGxtConfig|localConfigFloor|readLawFileAt|workingTreeReader|createDraftToken|verifyDraftToken)\(/],
];

/** The TypeScript lines under `dir` (tests and testing/ left out) that match a pattern, as `file:line: what`. */
function offences(dir: string, forbidden: readonly [string, RegExp][]): { files: number; found: string[] } {
  const found: string[] = [];
  let files = 0;
  for (const rel of fs.readdirSync(dir, { recursive: true }) as string[]) {
    if (!rel.endsWith(".ts") || ["tests", "testing"].includes(rel.split(path.sep)[0]!)) continue;
    files += 1;
    fs.readFileSync(path.join(dir, rel), "utf8")
      .split("\n")
      .forEach((line, i) => {
        if (/^\s*(\/\/|\*|\/\*)/.test(line)) return;
        for (const [what, pattern] of forbidden) if (pattern.test(line)) found.push(`${rel}:${String(i + 1)}: ${what}`);
      });
  }
  return { files, found };
}

test("A5.10: src/cli has no synchronous file, git or process call and no bridge", () => {
  const { files, found } = offences(path.join(getRepoRoot(), "src", "cli"), FORBIDDEN);
  assert.ok(files > 50, "the scan read src/cli");
  assert.deepEqual(found, []);
});

const BRIDGES: [string, RegExp][] = [
  ["a bridge or the sync platform", /\brunBridge(Sync|Promise)\b|\b(PlatformSync|ProcSync|ClockSync)\w*\b|\w*[bB]ridgePlatform\w*|\bverifyBridge\b/],
  ["a synchronous child process", /\b(spawnSync|execSync|execFileSync)\b(?=[^/]*from "node:child_process")/],
];
/** Files that run an Effect: node callbacks that start work with their fiber's services, and the npm ci broker's worker. */
const RUNS_AN_EFFECT = [
  "packages/cage/src/cage-process.ts",
  "packages/cage/src/cage-run.ts",
  "packages/cage/src/cage-watch-run.ts",
  "packages/missions/src/admission/launch.ts",
  "packages/missions/src/admission/serve.ts",
  "packages/missions/src/npm-ci/execute.ts",
];

test("S6.3: no package has a bridge or a synchronous child process; only the named files run an Effect", () => {
  const root = getRepoRoot();
  const runs = new Set<string>();
  let files = 0;
  for (const name of fs.readdirSync(path.join(root, "packages"))) {
    const src = path.join(root, "packages", name, "src");
    if (!fs.existsSync(src)) continue;
    const scan = offences(src, BRIDGES);
    files += scan.files;
    assert.deepEqual(scan.found, [], `packages/${name}`);
    for (const f of offences(src, [["run", /\bEffect\.run(Sync|Promise|Fork|Callback)/]]).found) runs.add(path.posix.join("packages", name, "src", f.split(":")[0]!));
  }
  assert.ok(files > 100, "the scan read the packages");
  assert.deepEqual([...runs].sort(), RUNS_AN_EFFECT);
});
