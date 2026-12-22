// MSN-0420 (#400 S2.3, A2.5) and MSN-0484 (S5.8, A5.9): the Clock seam reads time through effect's Clock, so TestClock
// fixes it; and no production source file reads the clock or sets a timer around it, but for the files named below.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";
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
  // Whole seconds floor, before 1970 too.
  assert.deepEqual(await runTest(at(-1), TestClock.layer()), { iso: "1969-12-31T23:59:59.999Z", seconds: "1969-12-31T23:59:59Z" });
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

// A2.5. Source only: comments are blanked first (their ranges from the TypeScript scanner, so `/*` or `//` inside a
// string, a regex or another comment hides no code), so a comment may name what it avoids. `new Date(v)` with an
// argument converts a value and is allowed; `new Date()` and `Date()` read the clock. Effect.sleep, Effect.timeout and
// Schedule run on effect's Clock, so TestClock drives them, and they are allowed.
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
const SCANNED = ["core", "git", "cage", "plane", "verify", "missions"].map((p) => `packages/${p}/src`).concat("src/cli");
/** The reads that stay, each with its reason. A file that no longer needs its entry fails the test. */
const EXCEPTIONS: Readonly<Record<string, readonly string[]>> = {
  // The sleep of the sync bridge platform itself; it goes with PlatformSyncLive (S6.3).
  "packages/git/src/clock-sync.ts": ["Atomics.wait"],
  // Scripts a plain node runs inside the sandbox, where effect does not exist.
  "packages/cage/src/sandbox-probe/canaries.ts": ["setTimeout"],
  // The broker's default BrokerClock (wall and monotonic time), which tests replace through its config.
  "packages/missions/src/admission/broker.ts": ["new Date()", "performance.now()"],
};
const READS: readonly [string, RegExp][] = [
  ["Date.now", /\bDate\s*(\.\s*now\b|\[\s*["'`]now["'`]\s*\])/],
  ["new Date()", /\bnew\s+Date\s*\(\s*\)/],
  ["new Date", /\bnew\s+Date\b(?!\s*\()/],
  ["Date()", /(?<![\w.$]|new\s+)\bDate\s*\(/],
  ["setTimeout", /\bsetTimeout\s*\(/],
  ["setInterval", /\bsetInterval\s*\(/],
  ["setImmediate", /\bsetImmediate\s*\(/],
  ["performance.now()", /\bperformance\.now\s*\(/],
  ["process.hrtime", /\bprocess\.hrtime\b/],
  ["Atomics.wait", /\bAtomics\.wait\s*\(/],
];

function sources(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) return e.name === "tests" || e.name === "testing" ? [] : sources(p);
    return e.isFile() && e.name.endsWith(".ts") ? [p] : [];
  });
}

/** `text` with every comment blanked to spaces, newlines kept so line numbers hold. */
function withoutComments(text: string): string {
  const file = ts.createSourceFile("scan.ts", text, ts.ScriptTarget.Latest, true);
  const chars = text.split("");
  const blank = (ranges: readonly ts.CommentRange[] | undefined) => {
    for (const r of ranges ?? []) for (let i = r.pos; i < r.end; i++) if (chars[i] !== "\n") chars[i] = " ";
  };
  const walk = (node: ts.Node): void => {
    blank(ts.getLeadingCommentRanges(text, node.pos));
    blank(ts.getTrailingCommentRanges(text, node.end));
    node.getChildren(file).forEach(walk);
  };
  walk(file);
  return chars.join("");
}

const readsIn = (text: string): [number, string][] =>
  withoutComments(text)
    .split("\n")
    .flatMap((line, i) => READS.filter(([, re]) => re.test(line)).map(([name]): [number, string] => [i + 1, name]));

test("A2.5, A5.9: production source reads no clock and sets no timer, but for the named exceptions", () => {
  const found: string[] = [];
  const used = new Map<string, Set<string>>();
  for (const dir of SCANNED) {
    const files = sources(path.join(ROOT, dir));
    assert.ok(files.length > 0, `no sources under ${dir}`);
    for (const file of files) {
      const rel = path.relative(ROOT, file);
      const text = fs.readFileSync(file, "utf8");
      if (!READS.some(([, re]) => re.test(text))) continue;
      for (const [line, name] of readsIn(text)) {
        if (EXCEPTIONS[rel]?.includes(name)) used.set(rel, (used.get(rel) ?? new Set()).add(name));
        else found.push(`${rel}:${line}: ${name}`);
      }
    }
  }
  assert.deepEqual(found, [], `use packages/core/src/clock.ts (or take time as an input):\n${found.join("\n")}`);
  assert.deepEqual(Object.fromEntries([...used].map(([f, n]) => [f, [...n].sort()])), Object.fromEntries(Object.entries(EXCEPTIONS).map(([f, n]) => [f, [...n].sort()])), "an exception that is not needed any more");
});

test("A2.5 guard flags each read and allows comments and new Date(v)", () => {
  const flagged = (src: string) => readsIn(src).map(([, name]) => name);
  assert.deepEqual(flagged("const t = Date.now();"), ["Date.now"]);
  assert.deepEqual(flagged("const t = Date['now']();"), ["Date.now"]);
  assert.deepEqual(flagged("const d = new Date( );"), ["new Date()"]);
  assert.deepEqual(flagged("const d = new Date;"), ["new Date"]);
  assert.deepEqual(flagged("const s = Date();"), ["Date()"]);
  assert.deepEqual(flagged("setTimeout(f, 1); setInterval(f, 1); setImmediate(f);"), ["setTimeout", "setInterval", "setImmediate"]);
  assert.deepEqual(flagged("performance.now(); process.hrtime.bigint(); Atomics.wait(a, 0, 0, 5);"), ["performance.now()", "process.hrtime", "Atomics.wait"]);
  assert.deepEqual(flagged("const d = new Date(v).toISOString(); let x: Date | null; isDate(v);"), []);
  assert.deepEqual(flagged("// Date.now() is avoided\n/* new Date() */ const x = 1;"), []);
  // A comment marker inside a comment, a string or a regex hides no code.
  assert.deepEqual(flagged("// packages/*/src\nDate.now();\n// */"), ["Date.now"]);
  assert.deepEqual(flagged('const u = "a//b"; Date.now();'), ["Date.now"]);
  assert.deepEqual(flagged("const g = `/*`; setTimeout(f, 1); // */"), ["setTimeout"]);
  assert.deepEqual(flagged("const r = /\\//; Date.now();"), ["Date.now"]);
});
