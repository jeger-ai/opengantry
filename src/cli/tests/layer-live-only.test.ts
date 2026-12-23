// MSN-0415 (#400 S1.4, A1.10, G11): a test layer is never live in a shipped bin. The *Test layers live only in
// packages/*/src/testing/, no production module imports them (OWNER-TESTING-LAYERS), and no package ships them.
import { runTest } from "#core/testing/run-test.js";
import { PlatformLive } from "#git/platform.js";
import type { Effect } from "effect";
import type { Platform } from "#git/services.js";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { loadTargetArchitecture } from "#missions/arch/target-architecture.js";

const sync = async <A, E>(effect: Effect.Effect<A, E, Platform>): Promise<A> => runTest(effect, PlatformLive);

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const npm = process.platform === "win32" ? "npm.cmd" : "npm";
// The configured owner rule itself, so this test checks the law that `gantry arch check` enforces.
const OWNER_RULE = (await sync(loadTargetArchitecture(ROOT))).rules.find((r) => r.id === "OWNER-TESTING-LAYERS");
assert.ok(OWNER_RULE?.kind === "owner", "TARGET_ARCHITECTURE.yaml has the OWNER-TESTING-LAYERS owner rule");
assert.deepEqual(OWNER_RULE.owners, ["packages/*/src/testing/**"]);
const TESTING_IMPORT = new RegExp(OWNER_RULE.pattern);
const PERMITTED = /^packages\/[^/]+\/src\/testing$/;

/** Production sources: tests are skipped, and of the testing/ directories only the permitted ones. */
function sources(rel: string): string[] {
  return readdirSync(path.join(ROOT, rel), { withFileTypes: true }).flatMap((d) => {
    const child = path.posix.join(rel, d.name);
    if (d.isDirectory()) return d.name === "tests" || PERMITTED.test(child) ? [] : sources(child);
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

test("a testing/ directory outside packages/*/src/ is walked, so a layer placed there is found", () => {
  assert.equal(PERMITTED.test("src/cli/testing"), false);
  assert.equal(PERMITTED.test("packages/git/src/sub/testing"), false);
  assert.ok(PERMITTED.test("packages/git/src/testing"));
});

