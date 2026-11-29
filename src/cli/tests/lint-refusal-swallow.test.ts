// MSN-0414 (#400 S1.3, A1.7): lint L1 fails every way of reaching an Effect combinator that can drop a refusal, a
// disable without `refusal-ok: <reason>`, and a file allowlist that differs from ADR-0064's.
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { ESLint } from "eslint";

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const eslint = new ESLint({ cwd: ROOT });

// Built by concatenation, so the contract import scan does not read the fixtures as this test's own imports.
const imp = (names: string, from: string): string => "import " + names + " from " + JSON.stringify(from) + ";\n";
const EFFECT = imp("{ Effect }", "effect");

async function problems(code: string, file = "packages/core/src/l1-fixture.ts"): Promise<string[]> {
  const [result] = await eslint.lintText(code, { filePath: path.join(ROOT, file) });
  return result.messages.map((m) => `${m.ruleId ?? "fatal"}: ${m.message}`);
}

async function assertL1(code: string, label: string): Promise<void> {
  const found = await problems(code);
  assert.ok(found.some((p) => p.startsWith("no-restricted-syntax:")), `${label} should fail L1, got ${JSON.stringify(found)}`);
}

test("L1 fails a combinator reached through Effect., a named import and an alias", async () => {
  const cases: Array<[string, string]> = [
    ["Effect.catchTag", EFFECT + 'export const x = (e: Effect.Effect<number, Error>) => e.pipe(Effect.catchTag("E", () => Effect.succeed(1)));\n'],
    ["Effect.orDie", EFFECT + "export const x = (e: Effect.Effect<number, Error>) => Effect.orDie(e);\n"],
    ["Effect.runSyncExit", EFFECT + "export const x = Effect.runSyncExit(Effect.succeed(1));\n"],
    ["Effect.ignore", EFFECT + "export const x = (e: Effect.Effect<number, Error>) => e.pipe(Effect.ignore);\n"],
    ["named catchTag", imp("{ catchTag }", "effect/Effect") + "export const x = catchTag;\n"],
    ["named mapError", imp("{ mapError as m }", "effect/Effect") + "export const x = m;\n"],
    ["import * as E", imp("* as E", "effect/Effect") + "export const x = E.catchTag;\n"],
    ["Effect as Fx", imp("{ Effect as Fx }", "effect") + "export const x = Fx.orDie;\n"],
    ["Schema.decodeUnknownOption", imp("{ Schema }", "effect") + "export const x = Schema.decodeUnknownOption(Schema.String);\n"],
    ["named decodeExit", imp("{ decodeUnknownExit }", "effect/Schema") + "export const x = decodeUnknownExit;\n"],
    ["Effect.all mode result", EFFECT + 'export const x = Effect.all([Effect.succeed(1)], { mode: "result" });\n'],
    ["Effect.forEach mode validate", EFFECT + 'export const x = Effect.forEach([1], (n) => Effect.succeed(n), { mode: "validate" });\n'],
  ];
  for (const [label, code] of cases) await assertL1(code, label);
});

test("L1 passes ordinary Effect code and look-alike names outside Effect", async () => {
  const code =
    EFFECT +
    "export const a = Effect.gen(function* () { return yield* Effect.succeed(1).pipe(Effect.map((n) => n + 1)); });\n" +
    'export const b = Effect.all([Effect.succeed(1)], { concurrency: 2 });\n' +
    'export const c = (p: Promise<number>) => p.catch(() => 0);\n' +
    'export const d = "abc".match(/b/);\n';
  assert.deepEqual(await problems(code), []);
});

test("a disable needs refusal-ok: <reason>; with one, the use passes", async () => {
  const use = "export const x = (e: Effect.Effect<number, Error>) => Effect.orDie(e);\n";
  const bare = await problems(EFFECT + "// eslint-disable-next-line no-restricted-syntax\n" + use);
  assert.ok(bare.some((p) => p.startsWith("gantry/refusal-ok-reason:")), JSON.stringify(bare));
  const otherReason = await problems(EFFECT + "// eslint-disable-next-line no-restricted-syntax -- it is fine\n" + use);
  assert.ok(otherReason.some((p) => p.startsWith("gantry/refusal-ok-reason:")), JSON.stringify(otherReason));
  const everyRule = await problems(EFFECT + "// eslint-disable-next-line -- every rule\n" + use);
  assert.ok(everyRule.some((p) => p.startsWith("gantry/refusal-ok-reason:")), JSON.stringify(everyRule));
  const reasoned = "// eslint-disable-next-line no-restricted-syntax -- refusal-ok: the bug is rethrown as a defect on purpose\n";
  assert.deepEqual(await problems(EFFECT + reasoned + use), []);
  const otherRule = "// eslint-disable-next-line no-control-regex -- intended\nexport const r = /\\x00/;\n";
  assert.deepEqual(await problems(otherRule), []);
});

function productionFiles(dir: string): string[] {
  return readdirSync(path.join(ROOT, dir), { withFileTypes: true }).flatMap((d) => {
    const rel = path.posix.join(dir, d.name);
    if (d.isDirectory()) return d.name === "tests" ? [] : productionFiles(rel);
    return d.name.endsWith(".ts") ? [rel] : [];
  });
}

// A blanket `/* eslint-disable */` also silences the reason rule, so ESLint cannot report it; this scan does.
test("no production file disables lint for a whole range without naming the rules", () => {
  const roots = ["src/cli", ...readdirSync(path.join(ROOT, "packages")).map((p) => `packages/${p}/src`)];
  const blanket = /eslint-disable(?!-next-line|-line)\s*(?:\*\/|--|$)/m;
  const offenders = roots.flatMap((r) => (existsSync(path.join(ROOT, r)) ? productionFiles(r) : [])).filter((f) => blanket.test(readFileSync(path.join(ROOT, f), "utf8")));
  assert.deepEqual(offenders, []);
  assert.ok(blanket.test("/* eslint-disable */") && blanket.test("// eslint-disable -- x") && !blanket.test("// eslint-disable-next-line no-x"));
});

function adrAllowlist(): string[] {
  const adr = readFileSync(path.join(ROOT, ".gitagent", "out-of-scope", "ADR-0064-effect-migration.md"), "utf8");
  const line = adr.split("\n").find((l) => l.includes("Only these files are exempt as a whole:"));
  assert.ok(line, "ADR-0064 names the L1 file allowlist");
  const items = [...line.slice(line.indexOf("as a whole:")).matchAll(/`([^`]+)`/g)].map((m) => m[1]);
  return items.flatMap((item) => {
    const brace = /^(.*)\{([^}]+)\}(.*)$/.exec(item);
    return brace ? brace[2].split(",").map((part) => brace[1] + part + brace[3]) : [item];
  });
}

test("the ESLint file allowlist equals ADR-0064's, and each listed file is exempt while others are not", async () => {
  const config = readFileSync(path.join(ROOT, "eslint.config.js"), "utf8");
  const block = /export const REFUSAL_OK_FILES = \[([^\]]*)\]/.exec(config)?.[1];
  assert.ok(block, "eslint.config.js exports REFUSAL_OK_FILES");
  const listed = [...block.matchAll(/"([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual([...listed].sort(), adrAllowlist().sort());
  const exempt = EFFECT + "export const x = Effect.runSyncExit(Effect.succeed(1));\n";
  for (const file of listed) assert.deepEqual(await problems(exempt, file), [], file);
  assert.notDeepEqual(await problems(exempt, "packages/core/src/refusal.ts"), []);
});
