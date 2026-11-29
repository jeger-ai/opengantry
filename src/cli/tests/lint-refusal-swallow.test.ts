// MSN-0414 (#400 S1.3, A1.7): lint L1 fails every way of reaching an Effect combinator that can drop a refusal, a
// disable without `refusal-ok: <reason>`, and a file allowlist that differs from ADR-0064's.
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { ESLint, Linter } from "eslint";
import tseslint from "typescript-eslint";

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
    ["Effect.forEach mode result", EFFECT + 'export const x = Effect.forEach([1], (n) => Effect.succeed(n), { mode: "result" });\n'],
    ["mode as const", EFFECT + 'export const x = Effect.all([Effect.succeed(1)], { mode: "result" as const });\n'],
    ["quoted mode key", EFFECT + 'export const x = Effect.all([Effect.succeed(1)], { "mode": "result" });\n'],
    ["options in a variable", EFFECT + 'const o = { mode: "result" } as const;\nexport const x = Effect.all([Effect.succeed(1)], o);\n'],
    ["spread options", EFFECT + 'const o = { mode: "result" } as const;\nexport const x = Effect.all([Effect.succeed(1)], { ...o });\n'],
    ["forEach options in a variable", EFFECT + 'const o = { mode: "result" } as const;\nexport const x = Effect.forEach([1], (n) => Effect.succeed(n), o);\n'],
    ["named all", imp("{ all }", "effect/Effect") + 'export const x = all([], { mode: "result" });\n'],
    ["Effect.mapErrorEager", EFFECT + "export const x = Effect.mapErrorEager;\n"],
    ["Effect.runSyncExitWith", EFFECT + "export const x = Effect.runSyncExitWith;\n"],
    ["Effect.raceAllFirst", EFFECT + "export const x = Effect.raceAllFirst;\n"],
    ["Effect.filterMapOrElse", EFFECT + "export const x = Effect.filterMapOrElse;\n"],
    ["root namespace", imp("* as Effect", "effect") + "export const x = Effect.Effect.orDie;\n"],
    ["Schema name for effect/Effect", imp("* as Schema", "effect/Effect") + "export const x = Schema.orDie;\n"],
    ["Schema as S", imp("{ Schema as S }", "effect") + "export const x = S.decodeUnknownOption;\n"],
    ["destructured", EFFECT + "const { orDie } = Effect;\nexport const x = orDie;\n"],
    ["copied", EFFECT + "const Fx = Effect;\nexport const x = Fx.orDie;\n"],
    ["assigned", EFFECT + "let Fx: unknown;\nFx = Effect;\nexport const x = Fx;\n"],
    ["computed", EFFECT + 'export const x = Effect["orDie"];\n'],
    ["re-export alias", "export { Effect as Fx } from " + JSON.stringify("effect") + ";\n"],
    ["re-export star", "export * as Fx from " + JSON.stringify("effect/Effect") + ";\n"],
    ["re-export member", "export { orDie } from " + JSON.stringify("effect/Effect") + ";\n"],
    ["cast copy", EFFECT + "const Fx = Effect as typeof Effect;\nexport const x = Fx.orDie;\n"],
    ["passed through a call", EFFECT + "const id = <T>(t: T): T => t;\nexport const x = id(Effect).orDie;\n"],
    ["in an object", EFFECT + "export const x = ({ Effect }).Effect.orDie;\n"],
    ["in an array", EFFECT + "export const x = [Effect][0].orDie;\n"],
    ["default parameter", EFFECT + "export const f = (Fx = Effect) => Fx.orDie;\n"],
    ["import equals", EFFECT + "import Fx = Effect;\nexport const x = Fx.orDie;\n"],
    ["dynamic import", "export const x = async () => (await im" + "port(" + JSON.stringify("effect/Effect") + ")).orDie;\n"],
    ["local alias export", EFFECT + "export { Effect as Fx };\n"],
    ["through a barrel namespace", imp("* as lib", "./barrel.js") + "export const x = lib.Effect.orDie;\n"],
    ["destructured from a barrel", imp("* as lib", "./barrel.js") + "const { Effect: Fx } = lib;\nexport const x = Fx.orDie;\n"],
    ["Schema through a barrel", imp("* as lib", "./barrel.js") + "export const x = lib.Schema.decodeUnknownOption;\n"],
    ["renamed from a barrel", imp("{ Effect as Fx }", "./barrel.js") + "export const x = Fx.orDie;\n"],
    ["copy of lib.Effect", imp("* as lib", "./barrel.js") + "const Fx = lib.Effect;\nexport const x = Fx.orDie;\n"],
    ["lib.Effect.all mode result", imp("* as lib", "./barrel.js") + 'export const x = lib.Effect.all([], { mode: "result" });\n'],
    ["copy of Effect.all", EFFECT + 'const collect = Effect.all;\nexport const x = collect([], { mode: "result" });\n'],
    ["copy of Effect.forEach", EFFECT + "export const each = Effect.forEach;\n"],
  ];
  for (const [label, code] of cases) await assertL1(code, label);
});

test("L1 passes ordinary Effect code and look-alike names outside Effect", async () => {
  const code =
    EFFECT +
    "export const a = Effect.gen(function* () { return yield* Effect.succeed(1).pipe(Effect.map((n) => n + 1)); });\n" +
    'export const b = Effect.all([Effect.succeed(1)], { concurrency: 2, mode: "default" });\n' +
    "export const e = Effect.forEach([1], (n) => Effect.succeed(n));\n" +
    "export const r = Effect.all({ mode: Effect.succeed(1), other: Effect.succeed(2) });\n" +
    "const effects = { a: Effect.succeed(1) };\nexport const r2 = Effect.all({ ...effects });\n" +
    imp("* as lib", "./barrel.js") + "export const l = lib.Effect.succeed(1).pipe(lib.Effect.map((n: number) => n));\n" +
    "export { Effect, Exit, Layer, Cause } from " + JSON.stringify("effect") + ";\n" +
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
  const weakened = [
    "// eslint-disable-next-line -- every rule\n" + use,
    "// eslint-disable-next-line no-restricted-syntax --- whatever\n" + use,
    "// eslint-disable-next-line no-restricted-syntax ---- refusal-ok\n" + use,
    use.trimEnd() + " // eslint-disable-line no-restricted-syntax\n",
    use.trimEnd() + " // eslint-disable-line no-restricted-syntax, gantry/refusal-ok-reason\n",
    '/* eslint no-restricted-syntax: "off" */\n' + use,
    '/* eslint "no-restricted-syntax": "off" */\n' + use,
    "/* eslint-disable no-restricted-syntax -- refusal-ok: everything below */\n" + use,
  ];
  for (const code of weakened) {
    const found = await problems(EFFECT + code);
    assert.ok(found.some((p) => p.startsWith("gantry/refusal-ok-reason:")), `${code}: ${JSON.stringify(found)}`);
  }
  const dashes = "// eslint-disable-next-line no-restricted-syntax --- refusal-ok: the defect is the intended outcome\n";
  assert.deepEqual(await problems(EFFECT + dashes + use), []);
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

/**
 * The directive forms that silence the reason rule itself, so only a scan outside ESLint sees them: a disable that
 * names no rule (`/* eslint-disable *\/`, `// eslint-disable-line`), a disable of a gantry rule, and an inline config
 * that changes no-restricted-syntax or a gantry rule.
 */
function silencesL1(comment: string): boolean {
  const directive = comment.trim().split(/\s-{2,}\s/)[0].trim();
  const m = /^(eslint-disable(?:-next-line|-line)?|eslint)(?:\s+([^]*))?$/.exec(directive);
  if (!m) return false;
  const names = (m[2] ?? "").split(",").map((r) => r.trim().replace(/^["']/, "").split(/["'\s:]/)[0]).filter(Boolean);
  if (m[1] === "eslint") return names.some((n) => n === "no-restricted-syntax" || n.startsWith("gantry/"));
  return names.length === 0 || names.some((n) => n.startsWith("gantry/"));
}

/** The comments of a file as the TypeScript parser sees them, so a `/*` inside a string is not a comment. */
const linter = new Linter({ configType: "flat" });
function commentsOf(file: string, text: string): string[] {
  linter.verify(text, [{ files: ["**/*.ts"], languageOptions: { parser: tseslint.parser } }], { filename: file });
  return linter.getSourceCode().getAllComments().map((c) => c.value);
}

test("no production file has a directive that silences lint L1's reason rule", () => {
  const roots = ["src/cli", ...readdirSync(path.join(ROOT, "packages")).map((p) => `packages/${p}/src`)];
  const files = roots.flatMap((r) => (existsSync(path.join(ROOT, r)) ? productionFiles(r) : []));
  const offenders = files.filter((f) => commentsOf(f, readFileSync(path.join(ROOT, f), "utf8")).some(silencesL1));
  assert.deepEqual(offenders, []);
  const hidden = 'export const s = "/*"; /* eslint-disable */\nexport const t = "*/";\n';
  assert.ok(commentsOf("hidden.ts", hidden).some(silencesL1), "a blanket disable after a string holding /* is found");
  for (const bad of [" eslint-disable ", " eslint-disable-line", " eslint-disable-next-line -- x", " eslint-disable gantry/refusal-ok-reason", ' eslint gantry/refusal-ok-reason: "off" ', ' eslint no-restricted-syntax: "off" ', ' eslint "no-restricted-syntax": "off" ', " eslint 'gantry/refusal-ok-reason': 'off', \"no-restricted-syntax\": 'off' "]) {
    assert.ok(silencesL1(bad), bad);
  }
  for (const good of [" eslint-disable-next-line no-control-regex -- intended", " eslint-disable-next-line no-restricted-syntax -- refusal-ok: x", " see eslint docs"]) {
    assert.equal(silencesL1(good), false, good);
  }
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
