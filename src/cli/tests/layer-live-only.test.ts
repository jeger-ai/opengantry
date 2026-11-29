// MSN-0415 (#400 S1.4, A1.10, G11): a test layer is never live in a shipped bin. The *Test layers live only in
// packages/*/src/testing/, no production module imports them (OWNER-TESTING-LAYERS), and no package ships them.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const npm = process.platform === "win32" ? "npm.cmd" : "npm";
const TESTING_IMPORT = /\b(?:from|import|require)\s*\(?\s*["'`](?:\.{1,2}\/|#)(?:[^"'`]*\/)?testing\/[^"'`]*["'`]/;

function sources(rel: string): string[] {
  return readdirSync(path.join(ROOT, rel), { withFileTypes: true }).flatMap((d) => {
    const child = path.posix.join(rel, d.name);
    if (d.isDirectory()) return d.name === "tests" || d.name === "testing" ? [] : sources(child);
    return d.name.endsWith(".ts") ? [child] : [];
  });
}

test("no production module imports a testing/ layer", () => {
  const roots = ["src/cli", ...readdirSync(path.join(ROOT, "packages")).map((p) => `packages/${p}/src`)].filter((r) => existsSync(path.join(ROOT, r)));
  const offenders = roots.flatMap(sources).filter((f) => TESTING_IMPORT.test(readFileSync(path.join(ROOT, f), "utf8")));
  assert.deepEqual(offenders, []);
  assert.ok(TESTING_IMPORT.test('import { PlatformTest } from "../testing/platform-test.js";'));
  assert.ok(TESTING_IMPORT.test('import { runTest } from "#core/testing/run-test.js";'));
  assert.ok(TESTING_IMPORT.test('import { x } from "./testing/x.js";'));
  assert.equal(TESTING_IMPORT.test('import { TestClock } from "effect/testing/TestClock";'), false, "effect/testing is OWNER-EFFECT-TESTING's");
});

test("the test layers exist only under packages/*/src/testing/", () => {
  const layers = readdirSync(path.join(ROOT, "packages"))
    .filter((p) => existsSync(path.join(ROOT, "packages", p, "src", "testing")))
    .map((p) => `packages/${p}/src/testing`);
  assert.ok(layers.includes("packages/git/src/testing") && layers.includes("packages/core/src/testing"), JSON.stringify(layers));
  const elsewhere = ["src/cli", ...readdirSync(path.join(ROOT, "packages")).map((p) => `packages/${p}/src`)]
    .filter((r) => existsSync(path.join(ROOT, r)))
    .flatMap(sources)
    .filter((f) => /\bexport (?:function|const) \w+Test\b/.test(readFileSync(path.join(ROOT, f), "utf8")));
  assert.deepEqual(elsewhere, []);
});

test("no package tarball lists a testing/ file (A1.10)", () => {
  for (const dir of [".", "packages/opengantry-cage", "packages/opengantry-verify"]) {
    const out = execFileSync(npm, ["pack", "--dry-run", "--json", "--ignore-scripts"], { cwd: path.join(ROOT, dir), encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    const files = (JSON.parse(out) as Array<{ files: Array<{ path: string }> }>)[0].files.map((f) => f.path);
    assert.ok(files.length > 0, dir);
    assert.deepEqual(files.filter((f) => f.includes("/testing/")), [], dir);
  }
});
