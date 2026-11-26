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

for (const compiler of COMPILERS) {
  test(`${compiler.name} type-checks the Effect probes (tsc -p ${PROJECT})`, () => {
    const version = runCompiler(compiler.argv, ["--version"]);
    assert.equal(version.status, 0, `${compiler.name} --version failed: ${version.stderr}`);
    console.log(`${compiler.name}: ${version.stdout.trim()}`);
    const result = runCompiler(compiler.argv, ["-p", PROJECT]);
    assert.equal(result.status, 0, `${compiler.name} failed on ${PROJECT}:\n${result.stdout}${result.stderr}`);
  });
}
