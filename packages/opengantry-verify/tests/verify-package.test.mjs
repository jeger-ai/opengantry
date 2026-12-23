// MSN-0342: the slim @jeger-ai/opengantry-verify package — shape, bin, library API and type declarations.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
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
  assert.deepEqual(Object.keys(pkg.dependencies).sort(), ["effect", "sigstore"]);
  assert.equal(pkg.dependencies.sigstore, root.dependencies.sigstore);
  assert.equal(pkg.dependencies.effect, root.dependencies.effect, "effect at the exact pin, for the types (the runtime is inlined)");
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
  const strays = files.filter((f) => !/^(README\.md|package\.json|dist\/(LICENSE|NOTICE|THIRD-PARTY-NOTICES\.txt|cli\.js|index\.js|index\.d\.ts|chunks\/[\w-]+\.js|types\/(core|git|verify)\/[\w/-]+\.d\.ts))$/.test(f));
  assert.deepEqual(strays, []);
  assert.ok(dry.size < 512 * 1024, `packed size ${String(dry.size)} bytes stays under 512 KiB`);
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

test("types: a consumer type-checks against dist/index.d.ts through the package exports (MSN-0342)", () => {
  const consumer = fs.mkdtempSync(path.join(os.tmpdir(), "og-verify-types-"));
  const scope = path.join(consumer, "node_modules", "@jeger-ai");
  fs.mkdirSync(scope, { recursive: true });
  fs.symlinkSync(pkgDir, path.join(scope, "opengantry-verify"), "dir");
  fs.symlinkSync(path.join(repoRoot, "node_modules", "sigstore"), path.join(consumer, "node_modules", "sigstore"), "dir");
  fs.symlinkSync(path.join(repoRoot, "node_modules", "effect"), path.join(consumer, "node_modules", "effect"), "dir");
  fs.symlinkSync(path.join(repoRoot, "node_modules", "@types"), path.join(consumer, "node_modules", "@types"), "dir");
  fs.writeFileSync(path.join(consumer, "package.json"), JSON.stringify({ type: "module" }));
  fs.writeFileSync(
    path.join(consumer, "tsconfig.json"),
    JSON.stringify({ compilerOptions: { module: "nodenext", moduleResolution: "nodenext", target: "es2023", strict: true, noEmit: true, skipLibCheck: false, types: ["node"] }, files: ["use.ts"] }),
  );
  fs.writeFileSync(
    path.join(consumer, "use.ts"),
    [
      'import { Effect, VerifyLive, runVerifyContractEffect, verifyResultSarif, type VerifyContractResult, type KeylessSignature } from "@jeger-ai/opengantry-verify";',
      'import { decodeVerifyInputEffect, verifyFactoryCandidateEffect, type VerifyInput } from "@jeger-ai/opengantry-verify";',
      // The documented way: no second copy of effect, and the decoded value is the exported type.
      'export const read = (raw: unknown): VerifyInput => Effect.runSync(decodeVerifyInputEffect(raw));',
      'export const assess = (root: string, input: VerifyInput) => Effect.runPromise(verifyFactoryCandidateEffect(root, input).pipe(Effect.map((r) => r.eligible), Effect.provide(VerifyLive)));',
      'const result: VerifyContractResult = await Effect.runPromise(runVerifyContractEffect({ cwd: ".", base: "HEAD~1", mode: "quick" }).pipe(Effect.provide(VerifyLive)));',
      'const status: "pass" | "fail" = result.status;',
      "const sig = result.signature as KeylessSignature | undefined;",
      'export const out = [status, sig?.kind, verifyResultSarif(result, "1").version];',
      "",
    ].join("\n"),
  );
  const tsc = spawnSync(path.join(repoRoot, "node_modules", ".bin", "tsc"), ["-p", consumer], { encoding: "utf8" });
  assert.equal(tsc.status, 0, `${tsc.stdout}${tsc.stderr}`);
});

test("types: the declarations index.d.ts reaches import no package the slim package does not depend on (MSN-0383)", () => {
  // The consumer check above resolves through a symlink into this repository, where every dev dependency is
  // installed; this walk catches an undeclared dependency.
  const map = { "#core/": "types/core/", "#git/": "types/git/", "#verify/": "types/verify/" };
  const seen = new Set();
  const bare = new Set();
  const visit = (rel) => {
    if (seen.has(rel)) return;
    seen.add(rel);
    const text = fs.readFileSync(path.join(pkgDir, "dist", rel), "utf8");
    for (const [, spec] of text.matchAll(/(?:from|import)\s*\(?\s*"([^"]+)"/g)) {
      const alias = Object.keys(map).find((k) => spec.startsWith(k));
      if (alias) visit(`${map[alias]}${spec.slice(alias.length).replace(/\.js$/, ".d.ts")}`);
      else if (spec.startsWith(".")) visit(path.posix.join(path.posix.dirname(rel), spec.replace(/\.js$/, ".d.ts")));
      else if (!spec.startsWith("node:")) bare.add(spec.split("/")[0]);
    }
  };
  visit("index.d.ts");
  assert.ok(seen.size > 5, "the walk follows the #core, #git and #verify imports");
  assert.deepEqual([...bare].filter((d) => !["effect", "sigstore"].includes(d)), [], `bare imports reachable from index.d.ts: ${[...bare].join(", ")}`);
});

test("types: no published declaration imports a package the slim package does not depend on, reachable or not (MSN-0383 review)", () => {
  const dry = JSON.parse(execFileSync(npm, ["pack", "--dry-run", "--json"], { cwd: pkgDir, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }))[0];
  const declarations = dry.files.map((f) => f.path).filter((f) => f.endsWith(".d.ts"));
  assert.ok(declarations.includes("dist/types/core/dependency-policy.d.ts"), "core declarations are still published");
  assert.ok(declarations.includes("dist/types/verify/factory-input.d.ts"));
  const offenders = declarations.filter((f) =>
    [...fs.readFileSync(path.join(pkgDir, f), "utf8").matchAll(/(?:from|import)\s*\(?\s*["']([^"']+)["']/g)].some(
      ([, spec]) => !/^(\.|#|node:)/.test(spec) && !["effect", "sigstore"].includes(spec.split("/")[0]),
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
