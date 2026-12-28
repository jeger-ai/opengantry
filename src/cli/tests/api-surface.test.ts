// MSN-0415 (#400 S1.4, A1.11, G5): scripts/api-surface-check.mjs generates one line per public export from the built
// .d.ts files, and reports the distance to api-surface.4x.txt (today's surface) and api-surface.5.0.txt (the §5 target).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { REFUSAL_FAMILY } from "#core/refusal.js";

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const SCRIPT = path.join(ROOT, "scripts", "api-surface-check.mjs");
const tmp = mkdtempSync(path.join(os.tmpdir(), "gantry-api-surface-"));
after(() => rmSync(tmp, { recursive: true, force: true }));

const run = (...args: string[]) => spawnSync(process.execPath, [SCRIPT, ...args], { encoding: "utf8" });
const surfaceFile = (name: string) => readFileSync(path.join(ROOT, name), "utf8").split("\n").filter((l) => l.trim() && !l.startsWith("#"));

function fixture(kernel: string, verify: string): string {
  const root = mkdtempSync(path.join(tmp, "root-"));
  mkdirSync(path.join(root, "dist", "cli"), { recursive: true });
  mkdirSync(path.join(root, "packages", "opengantry-verify", "dist"), { recursive: true });
  writeFileSync(path.join(root, "dist", "cli", "index.d.ts"), "export {};\n");
  writeFileSync(path.join(root, "dist", "cli", "kernel.d.ts"), kernel);
  writeFileSync(path.join(root, "packages", "opengantry-verify", "dist", "index.d.ts"), verify);
  symlinkSync(path.join(ROOT, "node_modules"), path.join(root, "node_modules"));
  return root;
}

test("a fixture surface: one sorted line per export with its kind and printed type; the runtime re-export is one line", () => {
  const root = fixture(
    "export declare function load(root: string): Promise<number>;\nexport interface Opts { b?: string; a: number }\nexport type Mode = \"x\" | \"y\";\n",
    'export { Effect, Exit, Layer, Cause } from "effect";\nexport declare const SCHEMA: "v1";\nexport declare class Box { n: number }\n',
  );
  const r = run("--print", "--root", root);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(r.stdout.trim().split("\n"), [
    "@jeger-ai/opengantry-verify Box class typeof Box",
    "@jeger-ai/opengantry-verify SCHEMA const \"v1\"",
    `@jeger-ai/opengantry-verify reexport effect@${JSON.parse(readFileSync(path.join(ROOT, "node_modules", "effect", "package.json"), "utf8")).version as string}`,
    "@jeger-ai/opengantry/kernel Mode type \"x\" | \"y\"",
    "@jeger-ai/opengantry/kernel Opts interface { a: number; b?: string | undefined }",
    "@jeger-ai/opengantry/kernel load function (root: string) => Promise<number>",
  ]);
});

test("the distance is the symmetric difference, and --expect fails above 0", () => {
  const root = fixture("export declare function a(): void;\nexport declare function b(): void;\n", "export {};\n");
  writeFileSync(path.join(root, "api-surface.4x.txt"), "# header\n@jeger-ai/opengantry/kernel a function () => void\n@jeger-ai/opengantry/kernel b function () => void\n");
  writeFileSync(path.join(root, "api-surface.5.0.txt"), "@jeger-ai/opengantry/kernel a function () => void\n@jeger-ai/opengantry/kernel c function () => void\n");
  const ok = run("--root", root, "--expect", "api-surface.4x.txt");
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /distance to api-surface\.4x\.txt: 0 /);
  assert.match(ok.stdout, /distance to api-surface\.5\.0\.txt: 2 \(1 only now, 1 only in the file\)/);
  const bad = run("--root", root, "--expect", "api-surface.5.0.txt");
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /\+ @jeger-ai\/opengantry\/kernel b /);
  assert.match(bad.stderr, /- @jeger-ai\/opengantry\/kernel c /);
});

test("A1.11, A2.13: today's surface is api-surface.4x.txt but for verifyInput (an Effect Schema since S2.8), VerifyInput (test evidence since S2.8c) and the verify engine on Effect (S3.2a), as api-surface.5.0.txt lists them, contentDigestAt on Effect (S3.2b), the contract, keyless, adapt and factory functions on Effect (S3.2c), the kernel's buildVerifyResultPayload on Effect (S3.3a), and the kernel's gate adapter on Effect (S3.3b), without GantryUserError (S6.1), and the kernel on Effect (S6.2); it is api-surface.5.0.txt exactly (A6.1, A6.3)", () => {
  const r = run("--expect", "api-surface.4x.txt");
  assert.equal(r.status, 1, r.stdout);
  assert.match(r.stdout, /distance to api-surface\.4x\.txt: 104 \(83 only now, 21 only in the file\)/);
  // The optional count of new skipped tests a verify result lets through (MSN-0529).
  assert.match(r.stderr, /\+ @jeger-ai\/opengantry-verify TestFileCounts interface \{[^\n]*new_skipped\?: number/);
  assert.match(r.stderr, /- @jeger-ai\/opengantry-verify GantryUserError class typeof GantryUserError/);
  assert.doesNotMatch(r.stderr, /\+ @jeger-ai\/opengantry-verify GantryUserError/);
  assert.match(r.stderr, /\+ @jeger-ai\/opengantry\/kernel GateExecAdapter type \(command: string, ctx: GateExecContext\) => Effect\.Effect<GateExecutionResult, GateExecError, ProcService \| FsService>/);
  assert.match(r.stderr, /\+ @jeger-ai\/opengantry\/kernel buildVerifyResultPayloadEffect function \([^\n]*\) => Effect\.Effect<VerifyResultPayload, never, MissionVerifyEnv>/);
  assert.match(r.stderr, /\+ @jeger-ai\/opengantry\/kernel KernelLive const Layer\.Layer<MissionVerifyEnv, never, never>/);
  assert.match(r.stderr, /\+ @jeger-ai\/opengantry-verify signVerifyResultKeylessEffect function \(result: VerifyContractResult, env\?: NodeJS\.ProcessEnv\) => Effect\.Effect<VerifyContractResult, KeylessRefusal, SigstoreApi>/);
  assert.match(r.stderr, /\+ @jeger-ai\/opengantry-verify SigstoreLive const Layer\.Layer<SigstoreApi, never, never>/);
  // Every method of an exported service is a line of its own (MSN-0506): a consumer calls it or implements it.
  assert.match(r.stderr, /\+ @jeger-ai\/opengantry-verify FsService\.readText service \(path: string\) => Effect\.Effect<string, FsError>/);
  // A failed read stays "no digest" (MSN-0393), so the error channel is never; the 5.0 file follows it (S6.1).
  assert.match(r.stderr, /\+ @jeger-ai\/opengantry-verify contentDigestAtEffect function \(root: string, rev: string, rel: string\) => Effect\.Effect<string \| null, never, GitService>/);
  assert.match(r.stderr, /\+ @jeger-ai\/opengantry-verify VerifyInput type \{[^\n]*testGates\?: string\[\]/);
  assert.match(r.stderr, /\+ @jeger-ai\/opengantry-verify verifyInput const Schema\.Struct</);
  assert.match(r.stderr, /- @jeger-ai\/opengantry-verify verifyInput const z\.ZodObject</);
  assert.match(r.stderr, /\+ @jeger-ai\/opengantry-verify runVerifyContractEffect function \(opts\?: VerifyContractOptions\) => Effect\.Effect<VerifyContractResult, VerifyRefusal, VerifyEnv>/);
  assert.match(r.stderr, /\+ @jeger-ai\/opengantry\/kernel verifyMissionEffect function \(input: VerifyMissionInput\) => Effect\.Effect<VerifyResultPayload, Refusal \| FsError, KernelEnv>/);
  const target = run("--expect", "api-surface.5.0.txt");
  assert.equal(target.status, 0, target.stderr);
});

test("api-surface.5.0.txt follows §5: the S1.3 refusal families, isRefusal, the service tags and one runtime line per library; no GantryUserError", () => {
  const target = surfaceFile("api-surface.5.0.txt");
  assert.deepEqual(target, [...new Set(target)].sort());
  const verify = (rest: string) => target.some((l) => l.startsWith(`@jeger-ai/opengantry-verify ${rest}`));
  for (const family of new Set(Object.values(REFUSAL_FAMILY))) assert.ok(verify(`${family} class `), family);
  for (const name of ["isRefusal function", "Refusal type", "VerifyLive const", "VerifyEnv type", "GitService class", "FsService class", "ProcService class", "SigstoreApi class", "SigstoreLive const"]) assert.ok(verify(name), name);
  assert.equal(target.filter((l) => / reexport effect@/.test(l)).length, 2);
  assert.equal(verify("GantryUserError "), false);
  assert.ok(target.every((l) => !/Promise</.test(l)), "no public export returns a Promise in 5.0");
  assert.ok(target.some((l) => l.startsWith("@jeger-ai/opengantry/kernel KernelLive const")));
  // MSN-0511: a caller written for 4.x stops at the import instead of taking an Effect for a result.
  const effects = target.filter((l) => / (?:function|const) \([^\n]*\) => Effect\.Effect</.test(l)).map((l) => l.split(" ")[1]!);
  assert.equal(effects.length, 13);
  assert.deepEqual(effects.filter((name) => !name.endsWith("Effect")), []);
});

test("an Effect service gives one line per method, so a removed one is a distance (MSN-0506)", () => {
  const service = (methods: string): string => `export declare class Files { static readonly Service: { ${methods} }; }\n`;
  const root = fixture("export {};\n", service("readonly read: (path: string) => string; readonly write: (path: string) => void"));
  const lines = run("--print", "--root", root).stdout.trim().split("\n");
  assert.deepEqual(lines.filter((l) => / service /.test(l)), ["@jeger-ai/opengantry-verify Files.read service (path: string) => string", "@jeger-ai/opengantry-verify Files.write service (path: string) => void"]);
});

test("a name exported as both a const and a type gives one line per meaning (the Effect Schema pattern)", () => {
  const root = fixture('export declare const Mode: { readonly a: 1 };\nexport type Mode = "a" | "b";\n', "export {};\n");
  const r = run("--print", "--root", root);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(r.stdout.trim().split("\n"), ["@jeger-ai/opengantry/kernel Mode const { readonly a: 1; }", '@jeger-ai/opengantry/kernel Mode type "a" | "b"']);
});

test("unknown or `=`-style arguments are refused, and --expect reads the file it names", () => {
  const root = fixture("export declare function a(): void;\n", "export {};\n");
  for (const bad of [["--expect=api-surface.5.0.txt"], ["--frobnicate"], ["--expect"]]) assert.equal(run("--root", root, ...bad).status, 1, bad.join(" "));
  mkdirSync(path.join(root, "elsewhere"));
  writeFileSync(path.join(root, "elsewhere", "api-surface.4x.txt"), "@jeger-ai/opengantry/kernel b function () => void\n");
  writeFileSync(path.join(root, "api-surface.4x.txt"), "@jeger-ai/opengantry/kernel a function () => void\n");
  assert.equal(run("--root", root, "--expect", "api-surface.4x.txt").status, 0);
  const named = run("--root", root, "--expect", "elsewhere/api-surface.4x.txt");
  assert.equal(named.status, 1);
  assert.match(named.stdout, /distance to elsewhere\/api-surface\.4x\.txt: 2 /);
});

test("a partial runtime re-export is listed by name, whitespace inside a literal is kept, and output modes refuse --expect", () => {
  const partial = fixture('export declare const LABEL: "a  b";\n', 'export { Effect } from "effect";\n');
  const r = run("--print", "--root", partial);
  assert.equal(r.status, 0, r.stderr);
  const lines = r.stdout.trim().split("\n");
  assert.ok(lines.includes('@jeger-ai/opengantry/kernel LABEL const "a  b"'), JSON.stringify(lines));
  assert.ok(lines.some((l) => / reexport-partial effect@\S+ Effect$/.test(l)) && !lines.some((l) => / reexport effect@/.test(l)), JSON.stringify(lines));
  for (const combo of [["--print", "--expect", "api-surface.4x.txt"], ["--write", "x.txt", "--expect", "api-surface.4x.txt"]]) {
    const c = run("--root", partial, ...combo);
    assert.equal(c.status, 1, combo.join(" "));
    assert.match(c.stderr, /cannot be combined/);
  }
});

