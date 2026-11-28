// MSN-0411 (#400 S1.2, A1.2): one Effect probe per package type-checks under both compilers the repository ships,
// TypeScript 7 (`node_modules/.bin/tsc`, what `npm run build` uses) and TypeScript 6 (`node_modules/typescript/bin/tsc6`).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../../../../", import.meta.url));
const PROJECT = path.join("test", "effect-compat");
const PROBES = ["core", "git", "cage", "plane", "verify", "missions", "cli"];
const BUNDLE_PROBES = ["cage-effects", "verify-cli-effects", "verify-index-effects"];

const COMPILERS: ReadonlyArray<{ name: string; argv: ReadonlyArray<string> }> = [
  { name: "TypeScript 7", argv: [path.join(ROOT, "node_modules", ".bin", "tsc")] },
  { name: "TypeScript 6", argv: [process.execPath, path.join(ROOT, "node_modules", "typescript", "bin", "tsc6")] },
];

function runCompiler(argv: ReadonlyArray<string>, args: ReadonlyArray<string>) {
  const [cmd, ...pre] = argv;
  return spawnSync(cmd!, [...pre, ...args], { cwd: ROOT, encoding: "utf8", timeout: 300_000 });
}

test("test/effect-compat has one probe file per package", () => {
  for (const probe of PROBES) {
    assert.ok(existsSync(path.join(ROOT, PROJECT, `${probe}.ts`)), `missing probe ${PROJECT}/${probe}.ts`);
  }
  assert.ok(existsSync(path.join(ROOT, PROJECT, "tsconfig.json")), `missing ${PROJECT}/tsconfig.json`);
});

test("the probe bundles' Effect modules (test/effect-compat/bundle/) are part of the type-checked project", () => {
  const list = runCompiler(COMPILERS[0]!.argv, ["-p", PROJECT, "--listFilesOnly"]);
  assert.equal(list.status, 0, list.stderr);
  const files = list.stdout.split(/\r?\n/).map((f) => f.split(path.sep).join("/"));
  for (const probe of BUNDLE_PROBES) {
    assert.ok(files.some((f) => f.endsWith(`test/effect-compat/bundle/${probe}.ts`)), `${probe}.ts is not type-checked`);
  }
});

for (const compiler of COMPILERS) {
  test(`${compiler.name} type-checks the Effect probes (tsc -p ${PROJECT})`, () => {
    const version = runCompiler(compiler.argv, ["--version"]);
    assert.equal(version.status, 0, `${compiler.name} --version failed: ${version.stderr}`);
    console.log(`${compiler.name}: ${version.stdout.trim()}`);
    const result = runCompiler(compiler.argv, ["-p", PROJECT]);
    assert.equal(result.status, 0, `${compiler.name} failed on ${PROJECT}:\n${result.stdout}${result.stderr}`);
  });
}
