// MSN-0488 (#400 A5.10): src/cli reads and writes files, runs git and starts processes through the platform services
// only. No synchronous call, no bridge and no Effect run outside the bins' runner is left.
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

test("A5.10: src/cli has no synchronous file, git or process call and no bridge", () => {
  const root = path.join(getRepoRoot(), "src", "cli");
  const found: string[] = [];
  let files = 0;
  for (const rel of fs.readdirSync(root, { recursive: true }) as string[]) {
    if (!rel.endsWith(".ts") || rel.split(path.sep)[0] === "tests") continue;
    files += 1;
    fs.readFileSync(path.join(root, rel), "utf8")
      .split("\n")
      .forEach((line, i) => {
        if (/^\s*(\/\/|\*|\/\*)/.test(line)) return;
        for (const [what, pattern] of FORBIDDEN) if (pattern.test(line)) found.push(`${rel}:${String(i + 1)}: ${what}`);
      });
  }
  assert.ok(files > 50, "the scan read src/cli");
  assert.deepEqual(found, []);
});
