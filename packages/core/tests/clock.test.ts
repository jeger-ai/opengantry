// MSN-0420 (#400 S2.3, A2.5): the Clock seam reads time through effect's Clock, so TestClock fixes it; and no source
// file in packages/core/src or packages/git/src reads the clock or sets a timer around it.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { Effect } from "effect";
import { TestClock } from "effect/testing";
import { nowIso, nowUtcSeconds } from "../src/clock.js";
import { isUtcTimestamp } from "../src/dependency-approval.js";
import { runTest } from "../src/testing/run-test.js";

const at = (ms: number) =>
  Effect.gen(function* () {
    yield* TestClock.setTime(ms);
    return { iso: yield* nowIso, seconds: yield* nowUtcSeconds };
  });

test("under TestClock both forms print the set instant", async () => {
  const ms = Date.UTC(2026, 10, 16, 8, 30, 5, 123);
  assert.deepEqual(await runTest(at(ms), TestClock.layer()), { iso: "2026-11-16T08:30:05.123Z", seconds: "2026-11-16T08:30:05Z" });
  assert.deepEqual(await runTest(at(Date.UTC(2026, 0, 1)), TestClock.layer()), { iso: "2026-01-01T00:00:00.000Z", seconds: "2026-01-01T00:00:00Z" });
});

test("TestClock.adjust moves the seam with it", async () => {
  const moved = Effect.gen(function* () {
    yield* TestClock.setTime(Date.UTC(2026, 10, 16, 23, 59, 59, 900));
    yield* TestClock.adjust("200 millis");
    return yield* nowUtcSeconds;
  });
  assert.equal(await runTest(moved, TestClock.layer()), "2026-11-17T00:00:00Z");
});

test("nowUtcSeconds is a timestamp dependency admission accepts", async () => {
  const { seconds } = await runTest(at(Date.UTC(2026, 1, 28, 12, 0, 0, 999)), TestClock.layer());
  assert.equal(seconds, "2026-02-28T12:00:00Z");
  assert.ok(isUtcTimestamp(seconds));
  assert.ok(isUtcTimestamp(await runTest(nowUtcSeconds)));
});

test("on the live clock both forms are now", async () => {
  const before = Date.now();
  const iso = await runTest(nowIso);
  const seconds = await runTest(nowUtcSeconds);
  const after = Date.now();
  assert.ok(Date.parse(iso) >= before && Date.parse(iso) <= after, iso);
  assert.ok(Date.parse(seconds) >= before - 1000 && Date.parse(seconds) <= after, seconds);
});

// A2.5. Source only: comments are dropped first, so a comment may name what it avoids. `new Date(v)` with an argument
// converts a value and is allowed; `new Date()` reads the clock.
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
const SCANNED = ["packages/core/src", "packages/git/src"];
const READS: readonly [string, RegExp][] = [
  ["Date.now()", /\bDate\.now\s*\(/],
  ["new Date()", /\bnew\s+Date\s*\(\s*\)/],
  ["setTimeout", /\bsetTimeout\s*\(/],
  ["setInterval", /\bsetInterval\s*\(/],
  ["performance.now()", /\bperformance\.now\s*\(/],
  ["process.hrtime", /\bprocess\.hrtime\b/],
];

function sources(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) return sources(p);
    return e.isFile() && e.name.endsWith(".ts") ? [p] : [];
  });
}

function withoutComments(text: string): string {
  // Keep newlines so line numbers hold; a `//` inside a string is rare enough here that the scan errs toward flagging.
  return text.replace(/\/\*[\s\S]*?\*\//g, (c) => c.replace(/[^\n]/g, " ")).replace(/(^|[^:"'`])\/\/.*$/gm, "$1");
}

test("A2.5: core and git source read no clock and set no timer", () => {
  const found: string[] = [];
  for (const dir of SCANNED) {
    const files = sources(path.join(ROOT, dir));
    assert.ok(files.length > 0, `no sources under ${dir}`);
    for (const file of files) {
      withoutComments(fs.readFileSync(file, "utf8"))
        .split("\n")
        .forEach((line, i) => {
          for (const [name, re] of READS) if (re.test(line)) found.push(`${path.relative(ROOT, file)}:${i + 1}: ${name}`);
        });
    }
  }
  assert.deepEqual(found, [], `use packages/core/src/clock.ts (or take time as an input):\n${found.join("\n")}`);
});

test("A2.5 guard flags each read and allows new Date(v)", () => {
  const flagged = (src: string) => READS.filter(([, re]) => withoutComments(src).split("\n").some((l) => re.test(l))).map(([n]) => n);
  assert.deepEqual(flagged("const t = Date.now();"), ["Date.now()"]);
  assert.deepEqual(flagged("const d = new Date( );"), ["new Date()"]);
  assert.deepEqual(flagged("setTimeout(f, 1); setInterval(f, 1);"), ["setTimeout", "setInterval"]);
  assert.deepEqual(flagged("performance.now(); process.hrtime.bigint();"), ["performance.now()", "process.hrtime"]);
  assert.deepEqual(flagged("const d = new Date(v).toISOString();"), []);
  assert.deepEqual(flagged("// Date.now() is avoided\n/* new Date() */ const x = 1;"), []);
});
