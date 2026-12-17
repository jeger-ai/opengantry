// MSN-0437 (#400 S2.5c, A2.8): no file in packages/core/src imports zod. Every core schema is an Effect Schema; the
// missions package, verify's factory input and MCP keep zod until S2.8 and S2.8b. The scan reads each file's syntax
// tree, so an import is found in any form and a "zod" in a comment or a string is not one.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const CORE_SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../../packages/core/src");

const isZod = (specifier: string): boolean => specifier === "zod" || specifier.startsWith("zod/");

/** `line: specifier` for each static import, re-export, `import()` or `require()` of zod in `text`. */
function zodImports(file: string, text: string): string[] {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const found: string[] = [];
  const hit = (node: ts.Node, specifier: ts.Expression | undefined): void => {
    if (specifier !== undefined && ts.isStringLiteralLike(specifier) && isZod(specifier.text)) {
      found.push(`${source.getLineAndCharacterOfPosition(node.getStart()).line + 1}: ${specifier.text}`);
    }
  };
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) hit(node, node.moduleSpecifier);
    else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) hit(node, node.argument.literal as ts.Expression);
    else if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(node.expression) && node.expression.text === "require"))) hit(node, node.arguments[0]);
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

function sourceFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const full = path.join(dir, e.name);
    return e.isDirectory() ? sourceFiles(full) : /\.(?:m|c)?tsx?$/.test(e.name) ? [full] : [];
  });
}

test("A2.8: no file in packages/core/src imports zod", () => {
  const files = sourceFiles(CORE_SRC);
  assert.ok(files.length > 40, "the scan reads core's sources");
  const hits = files.flatMap((file) => zodImports(file, fs.readFileSync(file, "utf8")).map((h) => `${path.relative(CORE_SRC, file)}:${h}`));
  assert.deepEqual(hits, []);
});

test("A2.8 guard: it flags each import form and nothing else", () => {
  const forms = [
    'import { z } from "zod";',
    'import * as z from "zod/mini";',
    'import type { ZodError } from "zod";',
    'export { z } from "zod/v4";',
    'export * from "zod";',
    'const z = await import("zod");',
    'const z = require("zod/mini");',
    'type E = import("zod").ZodError;',
  ];
  for (const form of forms) assert.deepEqual(zodImports("x.ts", `// header\n${form}\n`), [`2: ${form.match(/"(zod[^"]*)"/)![1]}`], form);
  const clean = ['// import { z } from "zod";', 'const s = "import { z } from \\"zod\\"";', 'import { Schema } from "effect";', 'import x from "zodiac";', "/* require(\"zod\") */"];
  assert.deepEqual(zodImports("x.ts", clean.join("\n")), []);
});
