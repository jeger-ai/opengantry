// MSN-0547 (issue #554): on native Windows every program says once, on stderr, that it is not supported. Nothing else changes.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { gitChildEnv } from "#git/git-env.js";
import { getRepoRoot } from "./test-git.js";

const BINS = path.join(getRepoRoot(), "dist", "cli");
const LINE = /^gantry: native Windows is not supported and not tested; use WSL2, which is Linux\. The cage cannot stop every process there\.\n/;

test("native Windows: one line on stderr from every program; stdout and the exit code stay", { skip: process.platform === "win32" }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "og-native-windows-"));
  const windows = path.join(dir, "windows.mjs"); // only our line is tried, not Windows itself
  fs.writeFileSync(windows, 'Object.defineProperty(process, "platform", { value: "win32" });\n');
  const cases: [bin: string, args: string[], status: number][] = [
    ["index.js", ["--version"], 0],
    ["cage-bin.js", ["--version"], 0],
    ["verify-bin.js", ["--version"], 0],
    ["index.js", ["perimeter", "--json"], 1], // no repository: the refusal is still one document on stdout
    ["index.js", ["no-such-command"], 2],
  ];
  for (const [bin, args, status] of cases) {
    const run = (...node: string[]) => spawnSync(process.execPath, [...node, path.join(BINS, bin), ...args], { cwd: dir, encoding: "utf8", env: gitChildEnv() });
    const [here, there] = [run(), run("--import", pathToFileURL(windows).href)];
    assert.equal(here.status, status, here.stderr);
    assert.doesNotMatch(here.stderr, /Windows/);
    assert.match(there.stderr, LINE);
    assert.deepEqual([there.status, there.stdout, there.stderr.replace(LINE, "")], [here.status, here.stdout, here.stderr], `${bin} ${args.join(" ")}`);
  }
});
