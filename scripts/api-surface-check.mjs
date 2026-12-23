#!/usr/bin/env node
// MSN-0415 (#400 S1.4, G5): the public API surface, one sorted line per export, generated from the built .d.ts files.
// A line is `<entry> <name> <kind> <type>`, the type printed by the TypeScript checker. Distance to a surface file is
// the number of lines in the symmetric difference.
//
//   node scripts/api-surface-check.mjs                 print the distance to api-surface.4x.txt and api-surface.5.0.txt
//   node scripts/api-surface-check.mjs --expect <file> also fail (exit 1) unless the distance to <file> is 0
//   node scripts/api-surface-check.mjs --print         print the current surface
//   node scripts/api-surface-check.mjs --write <file>  write the current surface to <file>
//   --root <dir> reads the entries and surface files below <dir> instead of this checkout (tests).
//
// api-surface.4x.txt is the 4.x surface (frozen by MSN-0415); api-surface.5.0.txt is the §5 target, at distance 0 at the
// release. The Effect runtime re-exported by verify and the kernel (`Effect`, `Exit`, `Layer`, `Cause`) counts as the single line
// `reexport effect@<version>`. Run after npm run build.
import console from "node:console";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { option, repoRoot } from "./signed-budgets.mjs";

/** The public entries: package export path and the .d.ts behind it. `.` and opengantry-cage export no JS. */
export const ENTRIES = [
  { entry: "@jeger-ai/opengantry", dts: "dist/cli/index.d.ts" },
  { entry: "@jeger-ai/opengantry/kernel", dts: "dist/cli/kernel.d.ts" },
  { entry: "@jeger-ai/opengantry-verify", dts: "packages/opengantry-verify/dist/index.d.ts" },
];
const RUNTIME_REEXPORTS = new Set(["Effect", "Exit", "Layer", "Cause"]);
const FLAGS = ts.TypeFormatFlags.NoTruncation | ts.TypeFormatFlags.UseFullyQualifiedType | ts.TypeFormatFlags.WriteArrowStyleSignature;

/** Every meaning of a symbol: a name exported as both a const and a type (the Effect Schema pattern) gives two lines. */
function kindsOf(sym) {
  const f = sym.flags;
  const kinds = [];
  if (f & ts.SymbolFlags.Class) kinds.push("class");
  else if (f & ts.SymbolFlags.Enum) kinds.push("enum");
  else {
    if (f & ts.SymbolFlags.Function) kinds.push("function");
    if (f & ts.SymbolFlags.Variable) kinds.push("const");
    if (f & ts.SymbolFlags.Interface) kinds.push("interface");
    if (f & ts.SymbolFlags.TypeAlias) kinds.push("type");
  }
  if (kinds.length === 0) kinds.push(f & ts.SymbolFlags.Module ? "namespace" : "other");
  return kinds;
}

function printed(checker, sym, decl, kind) {
  const type = kind === "interface" || kind === "type" ? checker.getDeclaredTypeOfSymbol(sym) : checker.getTypeOfSymbolAtLocation(sym, decl);
  if (kind === "interface") {
    const props = checker.getPropertiesOfType(type).map((p) => `${p.name}${p.flags & ts.SymbolFlags.Optional ? "?" : ""}: ${checker.typeToString(checker.getTypeOfSymbolAtLocation(p, decl), decl, FLAGS)}`);
    return `{ ${props.sort().join("; ")} }`;
  }
  return checker.typeToString(type, decl, FLAGS | ts.TypeFormatFlags.InTypeAlias);
}

/** An Effect service class prints as `typeof X`; what a consumer calls or implements is its `Service` shape (MSN-0506). */
function serviceMethods(checker, sym, decl) {
  if (!(sym.flags & ts.SymbolFlags.Class)) return [];
  const shape = checker.getPropertyOfType(checker.getTypeOfSymbolAtLocation(sym, decl), "Service");
  if (!shape) return [];
  const type = checker.getTypeOfSymbolAtLocation(shape, decl);
  return checker.getPropertiesOfType(type).map((p) => [p.name, checker.typeToString(checker.getTypeOfSymbolAtLocation(p, decl), decl, FLAGS)]);
}

/** Collapse whitespace outside string literals only, so `"a  b"` and `"a b"` stay different types. */
export function oneLine(type) {
  return type
    .split(/("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')/)
    .map((part, i) => (i % 2 === 1 ? part : part.replace(/\s+/g, " ")))
    .join("");
}

/** The surface lines of every entry, sorted. */
export function currentSurface(root = repoRoot) {
  const files = ENTRIES.map((e) => path.join(root, e.dts));
  for (const f of files) if (!existsSync(f)) throw new Error(`missing ${path.relative(root, f)} (run npm run build)`);
  const program = ts.createProgram(files, { noEmit: true, skipLibCheck: true, module: ts.ModuleKind.NodeNext, moduleResolution: ts.ModuleResolutionKind.NodeNext, target: ts.ScriptTarget.ES2022 });
  const checker = program.getTypeChecker();
  const effectVersion = JSON.parse(readFileSync(path.join(root, "node_modules", "effect", "package.json"), "utf8")).version;
  const lines = new Set();
  ENTRIES.forEach((e, i) => {
    const moduleSym = checker.getSymbolAtLocation(program.getSourceFile(files[i]));
    if (!moduleSym) return;
    const exports = checker.getExportsOfModule(moduleSym);
    // The runtime collapses to one line only when all four are re-exported; a partial set is listed by name.
    const runtime = /(-verify|\/kernel)$/.test(e.entry) ? exports.filter((x) => RUNTIME_REEXPORTS.has(x.name)).map((x) => x.name) : [];
    if (runtime.length === RUNTIME_REEXPORTS.size) lines.add(`${e.entry} reexport effect@${effectVersion}`);
    else for (const name of runtime) lines.add(`${e.entry} reexport-partial effect@${effectVersion} ${name}`);
    for (const exported of exports) {
      if (runtime.includes(exported.name)) continue;
      const sym = exported.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(exported) : exported;
      const decl = sym.declarations?.[0] ?? exported.declarations?.[0];
      for (const kind of kindsOf(sym)) lines.add(`${e.entry} ${exported.name} ${kind} ${decl ? oneLine(printed(checker, sym, decl, kind)) : "?"}`);
      for (const [method, type] of decl ? serviceMethods(checker, sym, decl) : []) lines.add(`${e.entry} ${exported.name}.${method} service ${oneLine(type)}`);
    }
  });
  return [...lines].sort();
}

export function readSurface(file) {
  return readFileSync(file, "utf8").split("\n").filter((l) => l.trim() && !l.startsWith("#"));
}

export function distance(a, b) {
  const A = new Set(a);
  const B = new Set(b);
  const onlyA = a.filter((l) => !B.has(l));
  const onlyB = b.filter((l) => !A.has(l));
  return { distance: onlyA.length + onlyB.length, onlyCurrent: onlyA, onlyTarget: onlyB };
}

const VALUE_FLAGS = new Set(["--root", "--write", "--expect"]);
const SURFACE_FILES = ["api-surface.4x.txt", "api-surface.5.0.txt"];

/** Refuse anything but the documented flags, so a mistyped `--expect=…` cannot pass without checking. */
function checkArgs(argv) {
  for (let i = 0; i < argv.length; i++) {
    if (VALUE_FLAGS.has(argv[i])) i++;
    else if (argv[i] !== "--print") throw new Error(`unknown argument ${JSON.stringify(argv[i])} (use --print, --write <file>, --expect <file>, --root <dir>)`);
  }
}

function main(argv) {
  checkArgs(argv);
  const modes = ["--print", "--write", "--expect"].filter((f) => argv.includes(f));
  if (modes.length > 1) throw new Error(`${modes.join(" and ")} cannot be combined: --expect would not be checked`);
  const rootArg = option(argv, "--root");
  const root = rootArg === undefined ? repoRoot : path.resolve(rootArg);
  const surface = currentSurface(root);
  if (argv.includes("--print")) {
    console.log(surface.join("\n"));
    return 0;
  }
  const write = option(argv, "--write");
  if (write !== undefined) {
    writeFileSync(path.resolve(root, write), `${surface.join("\n")}\n`);
    console.log(`api-surface: wrote ${surface.length} lines to ${write}`);
    return 0;
  }
  // A relative --expect path is read below the root; the file read is the one named.
  const expectArg = option(argv, "--expect");
  const expected = expectArg === undefined ? undefined : path.resolve(root, expectArg);
  if (expected !== undefined && !existsSync(expected)) throw new Error(`--expect: no file ${expectArg}`);
  const files = SURFACE_FILES.map((n) => path.join(root, n)).filter((f) => existsSync(f) && f !== expected);
  let failed = false;
  for (const file of expected === undefined ? files : [...files, expected]) {
    const d = distance(surface, readSurface(file));
    console.log(`api-surface: distance to ${path.relative(root, file)}: ${d.distance} (${d.onlyCurrent.length} only now, ${d.onlyTarget.length} only in the file)`);
    if (file === expected && d.distance > 0) {
      failed = true;
      for (const l of d.onlyCurrent) console.error(`  + ${l}`);
      for (const l of d.onlyTarget) console.error(`  - ${l}`);
    }
  }
  return failed ? 1 : 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (e) {
    console.error(`api-surface: ${e instanceof Error ? e.message : String(e)}`);
    process.exitCode = 1;
  }
}
