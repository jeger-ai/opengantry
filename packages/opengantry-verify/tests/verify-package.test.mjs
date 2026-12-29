// MSN-0342: the slim @jeger-ai/opengantry-verify package — shape, bin, library API and type declarations.
import assert from "node:assert/strict";
import { execFile, execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import test from "node:test";
import { fileURLToPath } from "node:url";

// These tests run git in temp repos; an inherited GIT_DIR (git sets it for hooks in a linked worktree) would point
// that git at the real repository.
for (const key of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_NAMESPACE"]) {
  delete process.env[key];
}

const pkgDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const repoRoot = path.resolve(pkgDir, "..", "..");
const npm = process.platform === "win32" ? "npm.cmd" : "npm";
const BIN = path.join(pkgDir, "dist", "cli.js");

/** The library API, in the order src/cli/verify-lib.ts exports it (runtime values only). */
const API = [
  "Cause",
  "DEFAULT_VERIFY_BASELINE",
  "DEFAULT_VERIFY_CONTRACT",
  "DependencyRefusal",
  "Effect",
  "Exit",
  "FsService",
  "GATE_SCHEMA",
  "GITHUB_ACTIONS_ISSUER",
  "GateRefusal",
  "GitService",
  "InputRefusal",
  "LawRefusal",
  "Layer",
  "MissionRefusal",
  "PolicyRefusal",
  "ProcService",
  "ScopeRefusal",
  "SigstoreApi",
  "SigstoreLive",
  "TraceRefusal",
  "UpgradeRefusal",
  "VERIFY_BASELINE_SCHEMA",
  "VERIFY_CONTRACT_SCHEMA",
  "VERIFY_DEPENDENCIES_SCHEMA",
  "VERIFY_RESULT_SCHEMA",
  "VERIFY_RESULT_SCHEMA_V2",
  "VerifyLive",
  "adaptPlanEffect",
  "checkKeylessSignatureEffect",
  "checkVerifyResultEffect",
  "contentDigestAtEffect",
  "decodeVerifyInputEffect",
  "isRefusal",
  "parseVerifyContractEffect",
  "runVerifyContractEffect",
  "signVerifyResultKeylessEffect",
  "verifyDependenciesProblem",
  "verifyFactoryCandidateEffect",
  "verifyInput",
  "verifyResultJUnit",
  "verifyResultSarif",
  "writeVerifyBaselineEffect",
];

function git(dir, ...args) {
  return execFileSync("git", ["-C", dir, "-c", "user.email=fixture@example.com", "-c", "user.name=Fixture", "-c", "commit.gpgsign=false", ...args], { encoding: "utf8" }).trim();
}

/** A repo whose verify.yaml allows app/ only, with one commit on top of the base. */
function repo(work) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "og-verify-pkg-")));
  git(dir, "init", "-q", "-b", "main");
  fs.mkdirSync(path.join(dir, "app"));
  fs.writeFileSync(path.join(dir, "app", "a.py"), "a\n");
  fs.writeFileSync(path.join(dir, "verify.yaml"), "schema: opengantry.verify.v1\nscope: { allowed_paths: [app] }\nchecks: [{ name: ok, run: 'true', expect: exit0 }]\n");
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "base");
  const base = git(dir, "rev-parse", "HEAD");
  for (const [rel, body] of Object.entries(work)) fs.writeFileSync(path.join(dir, rel), body);
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "work");
  return { dir, base };
}

test("package.json: the gantry-verify bin, the library export with types, declared runtime dependencies, no install scripts", () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(pkgDir, "package.json"), "utf8"));
  const root = JSON.parse(fs.readFileSync(path.join(repoRoot, "package.json"), "utf8"));
  assert.equal(pkg.name, "@jeger-ai/opengantry-verify");
  assert.equal(pkg.version, root.version, "released at the version of @jeger-ai/opengantry");
  assert.deepEqual(pkg.bin, { "gantry-verify": "dist/cli.js" });
  assert.deepEqual(pkg.exports, { ".": { types: "./dist/index.d.ts", default: "./dist/index.js" } });
  assert.deepEqual(Object.keys(pkg.dependencies), ["sigstore"], "effect is inlined, and its declarations are copied (MSN-0538)");
  for (const kind of ["peerDependencies", "optionalDependencies"]) assert.equal(pkg[kind], undefined);
  assert.equal(pkg.dependencies.sigstore, root.dependencies.sigstore);
  for (const hook of ["preinstall", "install", "postinstall", "prepare"]) assert.equal(pkg.scripts[hook], undefined, `no ${hook} script`);
  assert.equal(pkg.engines.node, "^24.15.0 || >=26");
});

test("bundle: only sigstore (lazily) and Node built-ins are imported at runtime", () => {
  const bare = new Map();
  const files = fs.readdirSync(path.join(pkgDir, "dist"), { recursive: true }).filter((f) => f.endsWith(".js"));
  for (const rel of files) {
    const text = fs.readFileSync(path.join(pkgDir, "dist", rel), "utf8");
    // esbuild emits minified ESM: `import{x as y}from"pkg";` and `import("sigstore")`.
    for (const m of text.matchAll(/(?:^|[;}\n])\s*import\s*(?:[\w$*{}\s,]+?\s*from\s*)?["']([^"']+)["']/g)) {
      if (!m[1].startsWith("node:") && !m[1].startsWith(".")) bare.set(m[1].split("/")[0], "static");
    }
    for (const m of text.matchAll(/\bimport\(\s*["']([^"']+)["']\s*\)/g)) {
      if (!m[1].startsWith("node:") && !m[1].startsWith(".")) bare.set(m[1], bare.get(m[1]) ?? "dynamic");
    }
  }
  assert.deepEqual(Object.fromEntries([...bare].sort()), { sigstore: "dynamic" });
  assert.ok(!files.some((f) => fs.readFileSync(path.join(pkgDir, "dist", f), "utf8").includes('from"#')), "no #core/#git/#verify specifier survives bundling");
});

test("bundle: the yaml licence stands once, in the file that holds yaml (MSN-0489)", () => {
  const dist = path.join(pkgDir, "dist");
  const files = fs.readdirSync(dist, { recursive: true }).filter((f) => f.endsWith(".js")).map((f) => [f, fs.readFileSync(path.join(dist, f), "utf8")]);
  const holding = (text) => files.filter(([, body]) => body.includes(text)).map(([f]) => f);
  const licence = fs.readFileSync(path.join(repoRoot, "node_modules", "yaml", "LICENSE"), "utf8").trim();
  assert.equal(holding(licence).length, 1);
  // A message only yaml's composer has.
  assert.deepEqual(holding("Nested mappings are not allowed in compact mappings"), holding(licence));
});

test("npm pack ships dist and README; dist holds the bin, the library, its chunks and declarations only", () => {
  const dry = JSON.parse(execFileSync(npm, ["pack", "--dry-run", "--json"], { cwd: pkgDir, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }))[0];
  const files = dry.files.map((f) => f.path);
  for (const required of ["README.md", "package.json", "dist/LICENSE", "dist/NOTICE", "dist/THIRD-PARTY-NOTICES.txt", "dist/cli.js", "dist/index.js", "dist/index.d.ts", "dist/types/verify/run.d.ts"]) {
    assert.ok(files.includes(required), `${required} is published`);
  }
  const strays = files.filter((f) => !/^(README\.md|package\.json|dist\/(LICENSE|NOTICE|THIRD-PARTY-NOTICES\.txt|cli\.js|index\.js|index\.d\.ts|chunks\/[\w-]+\.js|types\/(core|git|verify|effect)\/[\w/-]+\.d\.ts))$/.test(f));
  assert.deepEqual(strays, []);
  assert.ok(dry.size < 576 * 1024, `packed size ${String(dry.size)} bytes stays under 576 KiB`);
});

test("gantry-verify: the contract as its argument; exit 0 pass, 1 fail, SARIF on stdout (MSN-0342)", () => {
  const ok = repo({ "app/a.py": "b\n" });
  const pass = spawnSync(process.execPath, [BIN, "--base", ok.base], { cwd: ok.dir, encoding: "utf8" });
  assert.equal(pass.status, 0, pass.stderr);
  assert.match(pass.stderr, /^verify: PASS$/m);

  const bad = repo({ "README.md": "x\n" });
  const fail = spawnSync(process.execPath, [BIN, "verify.yaml", "--base", bad.base, "--format", "sarif"], { cwd: bad.dir, encoding: "utf8" });
  assert.equal(fail.status, 1, fail.stderr);
  assert.deepEqual(JSON.parse(fail.stdout).runs[0].results.map((r) => r.ruleId), ["verify/outside-allowed-paths"]);

  const version = spawnSync(process.execPath, [BIN, "--version"], { encoding: "utf8" });
  assert.equal(version.stdout.trim(), JSON.parse(fs.readFileSync(path.join(pkgDir, "package.json"), "utf8")).version);
  const usage = spawnSync(process.execPath, [BIN, "--base", ok.base, "--sign"], { cwd: ok.dir, encoding: "utf8" });
  assert.equal(usage.status, 2, "usage errors exit 2");
});

test("library: the documented API, and runVerifyContractEffect judges a change in process (MSN-0342)", async () => {
  const lib = await import("@jeger-ai/opengantry-verify");
  assert.deepEqual(Object.keys(lib).sort(), API);
  const { dir, base } = repo({ "app/a.py": "b\n" });
  // MSN-0448: the contract engine returns Effects, run with the package's own Effect and VerifyLive.
  const run = (opts) => lib.Effect.runPromise(lib.runVerifyContractEffect(opts).pipe(lib.Effect.provide(lib.VerifyLive)));
  const result = await run({ cwd: dir, base });
  assert.equal(result.schema, lib.VERIFY_RESULT_SCHEMA);
  assert.equal(result.status, "pass");
  assert.match(lib.verifyResultJUnit(result), /<testsuite name="gantry-verify-contract"/);
  await assert.rejects(run({ cwd: dir, base: "no-such-ref" }), (e) => lib.isRefusal(e) && e._tag === "InputRefusal" && e.gxtCode === "GXT_VERIFY_BASE_INVALID" && e.exitCode === 2);
});

test("library: dist/ alone, without node_modules, runs with only node and git (A6.2: a vendored copy, as a handover gate has it)", () => {
  const vendored = fs.mkdtempSync(path.join(os.tmpdir(), "og-verify-vendored-"));
  fs.cpSync(path.join(pkgDir, "dist"), path.join(vendored, "dist"), { recursive: true, filter: (src) => !/[\\/]dist[\\/]types([\\/]|$)/.test(src) });
  fs.writeFileSync(path.join(vendored, "package.json"), JSON.stringify({ type: "module" }));
  const { dir, base } = repo({ "app/a.py": "b\n" });
  fs.writeFileSync(
    path.join(vendored, "gate.mjs"),
    `import * as lib from "./dist/index.js";
const run = (base) => lib.Effect.runPromise(lib.runVerifyContractEffect({ cwd: ${JSON.stringify(dir)}, base }).pipe(lib.Effect.provide(lib.VerifyLive)));
const refused = await run("no-such-ref").then(() => null, (e) => (lib.isRefusal(e) ? [e._tag, e.gxtCode, e.exitCode] : String(e)));
console.log(JSON.stringify({ status: (await run(${JSON.stringify(base)})).status, refused }));
`,
  );
  // PATH holds node, git and the shell the contract's check runs in; nothing resolves from this repository.
  const bin = path.join(vendored, "bin");
  fs.mkdirSync(bin);
  const which = (name) => execFileSync("/bin/sh", ["-c", `command -v ${name}`], { encoding: "utf8" }).trim();
  for (const [name, target] of [["node", process.execPath], ["git", which("git")], ["sh", which("sh")], ["bash", which("bash")]]) fs.symlinkSync(target, path.join(bin, name));
  const r = spawnSync(process.execPath, ["gate.mjs"], { cwd: vendored, encoding: "utf8", env: { PATH: bin, HOME: vendored } });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), { status: "pass", refused: ["InputRefusal", "GXT_VERIFY_BASE_INVALID", 2] });
});

test("types: a consumer type-checks against the packed package, without effect and with another version of it (MSN-0342, MSN-0538)", async () => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "og-verify-types-"));
  const [{ filename }] = JSON.parse(execFileSync(npm, ["pack", "--json", "--pack-destination", scratch], { cwd: pkgDir, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }));
  const linked = (consumer, ...names) => {
    for (const name of names) fs.symlinkSync(path.join(repoRoot, "node_modules", name), path.join(consumer, "node_modules", name), "dir");
  };
  // What `npm install` puts there: the package's own files, copied, so nothing resolves through this repository.
  const check = (name, lines, prepare = () => undefined) => {
    const consumer = path.join(scratch, name);
    const installed = path.join(consumer, "node_modules", "@jeger-ai", "opengantry-verify");
    fs.mkdirSync(installed, { recursive: true });
    execFileSync("tar", ["-xzf", path.join(scratch, filename), "--strip-components=1", "-C", installed]);
    linked(consumer, "sigstore", "@types");
    prepare(consumer);
    fs.writeFileSync(path.join(consumer, "package.json"), JSON.stringify({ type: "module" }));
    fs.writeFileSync(path.join(consumer, "use.ts"), [...lines, ""].join("\n"));
    const resolution = name === "bundler" ? { module: "esnext", moduleResolution: "bundler" } : { module: "nodenext", moduleResolution: "nodenext" };
    const compilerOptions = { ...resolution, target: "es2023", lib: ["es2023", "esnext"], strict: true, noEmit: true, skipLibCheck: false, types: ["node"] };
    fs.writeFileSync(path.join(consumer, "tsconfig.json"), JSON.stringify({ compilerOptions, files: ["use.ts"] }));
    return new Promise((resolve) => execFile(path.join(repoRoot, "node_modules", ".bin", "tsc"), ["-p", consumer], { encoding: "utf8" }, (e, out, err) => resolve({ status: e ? e.code : 0, out: out + err })));
  };
  const use = [
    'import { Cause, Effect, Exit, FsService, VerifyLive, checkVerifyResultEffect, isRefusal, runVerifyContractEffect, verifyResultSarif, type VerifyContractResult, type KeylessSignature } from "@jeger-ai/opengantry-verify";',
    'import { decodeVerifyInputEffect, verifyFactoryCandidateEffect, type VerifyInput } from "@jeger-ai/opengantry-verify";',
    // The documented way: no second copy of effect, and the decoded value is the exported type.
    'export const read = (raw: unknown): VerifyInput => Effect.runSync(decodeVerifyInputEffect(raw));',
    'export const assess = (root: string, input: VerifyInput) => Effect.runPromise(verifyFactoryCandidateEffect(root, input).pipe(Effect.map((r) => r.eligible), Effect.provide(VerifyLive)));',
    'const result: VerifyContractResult = await Effect.runPromise(runVerifyContractEffect({ cwd: ".", base: "HEAD~1", mode: "quick" }).pipe(Effect.provide(VerifyLive)));',
    'const status: "pass" | "fail" = result.status;',
    "const sig = result.signature as KeylessSignature | undefined;",
    'export const out = [status, sig?.kind, verifyResultSarif(result, "1").version];',
    'const exit = await Effect.runPromiseExit(checkVerifyResultEffect("x.json").pipe(Effect.provide(VerifyLive)));',
    "const why: unknown = Exit.isFailure(exit) ? Cause.squash(exit.cause) : null;",
    "export const code: string | null = isRefusal(why) ? why.gxtCode : null;",
    'export const size: number = await Effect.runPromise(Effect.gen(function* () { return (yield* (yield* FsService).readText("a")).length; }).pipe(Effect.provide(VerifyLive)));',
    // Typed, not any: a declaration that is missing would make every line above pass.
    "// @ts-expect-error a commit id is text",
    "export const wrong: number = result.head;",
    "// @ts-expect-error the services are missing",
    'export const unprovided = Effect.runPromise(runVerifyContractEffect({ cwd: "." }));',
  ];
  const other = (consumer) => {
    const dir = path.join(consumer, "node_modules", "effect");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "effect", version: "3.0.0", type: "module", exports: { ".": { types: "./index.d.ts" } } }));
    fs.writeFileSync(path.join(dir, "index.d.ts"), "export declare const Effect: never;\n");
  };
  const runs = await Promise.all([check("nodenext", use), check("bundler", use), check("other-effect", use, other)]);
  for (const r of runs) assert.equal(r.status, 0, r.out);
  assert.equal(fs.existsSync(path.join(scratch, "nodenext", "node_modules", "effect")), false);
});

test("types: the declarations index.d.ts reaches import no package the slim package does not depend on (MSN-0383)", () => {
  // The consumer check above resolves through a symlink into this repository, where every dev dependency is
  // installed; this walk catches an undeclared dependency.
  const map = { "#effect/": "types/effect/", "#core/": "types/core/", "#git/": "types/git/", "#verify/": "types/verify/" };
  const seen = new Set();
  const bare = new Set();
  const visit = (rel) => {
    if (seen.has(rel)) return;
    seen.add(rel);
    const text = fs.readFileSync(path.join(pkgDir, "dist", rel), "utf8");
    for (const [, spec] of text.matchAll(/(?:from|import)\s*\(?\s*"([^"]+)"/g)) {
      if (spec === "#effect") {
        visit("types/effect/index.d.ts");
        continue;
      }
      const alias = Object.keys(map).find((k) => spec.startsWith(k));
      if (alias) visit(`${map[alias]}${spec.slice(alias.length).replace(/\.[jt]s$/, ".d.ts")}`);
      else if (spec.startsWith(".")) visit(path.posix.join(path.posix.dirname(rel), spec.replace(/\.[jt]s$/, ".d.ts")));
      else if (!spec.startsWith("node:")) bare.add(spec.split("/")[0]);
    }
  };
  visit("index.d.ts");
  assert.ok(seen.size > 5, "the walk follows the #core, #git and #verify imports");
  assert.ok(seen.has("types/effect/Effect.d.ts"), "the walk follows the copied declarations of effect");
  assert.deepEqual([...bare].filter((d) => d !== "sigstore"), [], `bare imports reachable from index.d.ts: ${[...bare].join(", ")}`);
});

test("types: no published declaration imports a package the slim package does not depend on, reachable or not (MSN-0383 review)", () => {
  const dry = JSON.parse(execFileSync(npm, ["pack", "--dry-run", "--json"], { cwd: pkgDir, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }))[0];
  const declarations = dry.files.map((f) => f.path).filter((f) => f.endsWith(".d.ts"));
  assert.ok(declarations.includes("dist/types/core/dependency-policy.d.ts"), "core declarations are still published");
  assert.ok(declarations.includes("dist/types/verify/factory-input.d.ts"));
  const offenders = declarations.filter((f) =>
    [...fs.readFileSync(path.join(pkgDir, f), "utf8").matchAll(/(?:from|import)\s*\(?\s*["']([^"']+)["']/g)].some(
      ([, spec]) => !/^(\.|#|node:)/.test(spec) && spec.split("/")[0] !== "sigstore",
    ),
  );
  assert.deepEqual(offenders, []);
});

test("the notices name every inlined package with its license text (MSN-0506)", () => {
  const dist = path.join(pkgDir, "dist");
  const read = (file) => fs.readFileSync(file, "utf8");
  const root = path.resolve(pkgDir, "..", "..");
  for (const f of ["LICENSE", "NOTICE"]) assert.equal(read(path.join(dist, f)), read(path.join(root, f)));
  const text = read(path.join(dist, "THIRD-PARTY-NOTICES.txt"));
  for (const name of ["effect", "@effect/platform-node-shared", "yaml"]) {
    const { version } = JSON.parse(read(path.join(root, "node_modules", name, "package.json")));
    assert.ok(text.includes(`${name} ${version} (`), name);
    assert.ok(text.includes(read(path.join(root, "node_modules", name, "LICENSE")).trim()), `${name}'s license text`);
  }
  assert.equal(text.match(/^\S+ \d+\.\d+\.\d+\S* \(/gm).length, 3, "a new inlined package: name it here and in the README");
});

test("library: the strict decoder refuses what the factory refuses and returns what it accepts (MSN-0506)", async () => {
  const lib = await import("@jeger-ai/opengantry-verify");
  const seed = JSON.parse(fs.readFileSync(path.join(pkgDir, "..", "..", "src", "cli", "tests", "fixtures", "edge-schemas", "verify-input.seed.json"), "utf8"));
  assert.deepEqual(lib.Effect.runSync(lib.decodeVerifyInputEffect(seed)), seed);
  assert.throws(() => lib.Effect.runSync(lib.decodeVerifyInputEffect({ ...seed, job: { ...seed.job, extra: 1 } })), (e) => lib.isRefusal(e) && e.gxtCode === "GXT_VERIFY_INPUT_INVALID" && /extra/.test(e.message));
});

test("types: no published declaration points to a map that is not there (MSN-0506)", () => {
  const dist = path.join(pkgDir, "dist");
  const stale = fs.readdirSync(dist, { recursive: true }).filter((f) => f.endsWith(".d.ts") && fs.readFileSync(path.join(dist, f), "utf8").includes("sourceMappingURL"));
  assert.deepEqual(stale, []);
});
