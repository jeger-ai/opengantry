// DoD 1 (MSN-0252): package shape — bin, no dependencies, no install scripts, engines, clean install.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { installTarball, npm, packOnce, pkgDir } from "./helpers.mjs";

const HEAVY = ["better-sqlite3", "sqlite-vec", "@modelcontextprotocol/sdk", "ajv", "ajv-formats", "yaml", "zod", "@clack/prompts"];

test("package.json publishes only the gantry-cage bin, with no dependencies (MSN-0258, #400 S5.7)", () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(pkgDir, "package.json"), "utf8"));
  assert.equal(pkg.name, "@jeger-ai/opengantry-cage");
  assert.deepEqual(pkg.bin, { "gantry-cage": "dist/cli/index.js" });
  assert.equal(pkg.dependencies, undefined);
  assert.equal(pkg.optionalDependencies, undefined);
  assert.equal(pkg.peerDependencies, undefined);
  for (const hook of ["preinstall", "install", "postinstall", "prepare"]) {
    assert.equal(pkg.scripts[hook], undefined, `no ${hook} script`);
  }
  assert.equal(pkg.engines.node, "^24.15.0 || >=26");
});

test("bundle imports only Node built-ins at runtime", () => {
  const bundle = fs.readFileSync(path.join(pkgDir, "dist", "packages", "cage", "src", "opengantry-cage.js"), "utf8");
  const bare = new Set();
  // esbuild emits minified ESM: `import{x as y}from"pkg";` (no spaces, not line-anchored).
  for (const m of bundle.matchAll(/\bimport\s*(?:[\w$*{}\s,]+?\s*from\s*)?["']([^"']+)["']/g)) {
    const spec = m[1];
    if (!spec.startsWith("node:") && !spec.startsWith(".")) bare.add(spec);
  }
  assert.deepEqual([...bare].sort(), []);
  assert.ok(fs.existsSync(path.join(pkgDir, "dist", "cli", "index.js")), "dist/cli/index.js entry (push guard target)");
});

test("npm pack ships dist, its notices and README only; a clean install resolves nothing else", () => {
  const dry = JSON.parse(execFileSync(npm, ["pack", "--dry-run", "--json"], { cwd: pkgDir, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }))[0];
  const files = dry.files.map((f) => f.path).sort();
  assert.deepEqual(files, ["README.md", "dist/LICENSE", "dist/NOTICE", "dist/THIRD-PARTY-NOTICES.txt", "dist/cli/index.js", "dist/packages/cage/src/opengantry-cage.js", "package.json"]);

  const dir = installTarball(packOnce());
  const ls = JSON.parse(execFileSync(npm, ["ls", "--json", "--all"], { cwd: dir, encoding: "utf8" }));
  const names = new Set();
  const walk = (deps) => {
    for (const [name, info] of Object.entries(deps ?? {})) {
      names.add(name);
      walk(info.dependencies);
    }
  };
  walk(ls.dependencies);
  assert.deepEqual([...names].sort(), ["@jeger-ai/opengantry-cage"]);
  const installed = path.join(dir, "node_modules", "@jeger-ai", "opengantry-cage");
  assert.ok(!fs.existsSync(path.join(installed, "node_modules")), "no nested node_modules");
  for (const name of HEAVY) assert.ok(!fs.existsSync(path.join(dir, "node_modules", name)), `${name} not installed`);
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
