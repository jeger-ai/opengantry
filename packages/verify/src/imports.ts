// MSN-0449 (#400 S3.2b): source trees over GitService and FsService. A failed git read refuses GXT_VERIFY_GIT_FAILED
// (exit 2); on disk only a missing file is absent, any other error fails.
import path from "node:path";
import { Effect } from "effect";
import { extractImportSites } from "#core/import-scanner.js";
import { patternCoversPath } from "#core/path-glob.js";
import { type FsError, FsService, type GitService } from "#git/services.js";
import type { VerifyContract, VerifyLayer } from "./contract.js";
import { type DiffRefusal, gitText } from "./diff.js";
import { extractPythonImports, type PythonImport } from "./python-imports.js";

/**
 * Import and layer rules of a verify contract (ADR-0051, MSN-0279). Each changed file's imports are read at HEAD
 * (or from disk with --worktree) and at the base; only imports the change adds count. JS/TS import sites come from
 * the shared import scanner, Python ones from python-imports.ts. Findings carry specifiers and repository paths,
 * never source text.
 */

/** What reading a source tree fails with, and needs. */
type TreeRefusal = DiffRefusal | FsError;
export type Tree<A> = Effect.Effect<A, TreeRefusal, GitService | FsService>;

/** One tree to read files from: a commit, or the working tree. */
export interface SourceTree {
  has(rel: string): Tree<boolean>;
  read(rel: string): Tree<string | null>;
}

export interface ImportViolation {
  file: string;
  line: number;
  spec: string;
}

export interface LayerViolation extends ImportViolation {
  /** The repository path the import resolved to. */
  target: string;
  /** The layer the target belongs to. */
  layer: string;
}

export interface ImportFindings {
  imports: { name: string; why: string | null; violations: ImportViolation[] }[];
  layers: { name: string; violations: LayerViolation[] }[];
  /** Files an imports or layers rule covers whose language verify cannot parse. */
  skipped: string[];
}

const JS_EXT = [".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".mts", ".cts"];

type Lang = "js" | "py";

function langOf(rel: string): Lang | null {
  const ext = path.posix.extname(rel);
  if (JS_EXT.includes(ext)) return "js";
  return ext === ".py" ? "py" : null;
}

const listed = (root: string, args: string[]): Tree<Set<string>> => Effect.map(gitText(root, args), (out) => new Set(out.split("\0").filter(Boolean)));

export function gitSourceTree(root: string, rev: string): Tree<SourceTree> {
  return Effect.map(listed(root, ["ls-tree", "-r", "-z", "--name-only", rev]), (files) => ({
    has: (rel) => Effect.succeed(files.has(rel)),
    read: (rel) => (files.has(rel) ? gitText(root, ["cat-file", "blob", `${rev}:${rel}`]) : Effect.succeed(null)),
  }));
}

export function diskSourceTree(root: string): Tree<SourceTree> {
  const abs = (rel: string): string => path.join(root, ...rel.split("/"));
  return Effect.map(listed(root, ["ls-files", "-z", "--cached", "--others", "--exclude-standard"]), (files) => ({
    has: (rel) => (files.has(rel) ? Effect.flatMap(Effect.service(FsService), (f) => Effect.map(f.stat(abs(rel), { follow: true }), (k) => k !== null && k !== "directory")) : Effect.succeed(false)),
    read: (rel) =>
      Effect.flatMap(Effect.service(FsService), (f) => f.readText(abs(rel))).pipe(
        // eslint-disable-next-line no-restricted-syntax -- refusal-ok: a file the working tree no longer holds reads as absent
        Effect.catchTag("NotFound", () => Effect.succeed(null)),
      ),
  }));
}

/** One import as rules see it: the specifier to report, module names to match, repository paths it lands in. */
interface Resolved {
  line: number;
  spec: string;
  modules: string[];
  targets: string[];
}

function firstExisting(tree: SourceTree, candidates: string[]): Tree<string | null> {
  return Effect.gen(function* () {
    for (const c of candidates) if (yield* tree.has(c)) return c;
    return null;
  });
}

function jsCandidates(base: string): string[] {
  const swapped = /\.(m|c)?js$/.test(base) ? [".ts", ".tsx", ".mts", ".cts"].map((e) => base.replace(/\.(m|c)?js$/, e)) : [];
  return [base, ...swapped, ...JS_EXT.map((e) => `${base}${e}`), ...JS_EXT.map((e) => `${base}/index${e}`)];
}

/** Repository path a JS/TS specifier points to, or null for a package. */
function resolveJs(from: string, spec: string, aliases: Record<string, string>, tree: SourceTree): Tree<string | null> {
  let base: string | null = null;
  if (spec.startsWith("./") || spec.startsWith("../")) {
    base = path.posix.normalize(path.posix.join(path.posix.dirname(from), spec));
  } else {
    const key = Object.keys(aliases).filter((k) => spec === k || spec.startsWith(k)).sort((a, b) => b.length - a.length)[0];
    if (key !== undefined) {
      const target = aliases[key]!;
      const rest = spec.slice(key.length);
      base = path.posix.normalize(target === "." ? rest || "." : `${target}${rest}`);
    }
  }
  if (base === null || base.startsWith("..")) return Effect.succeed(null);
  const b = base;
  return Effect.map(firstExisting(tree, jsCandidates(b)), (hit) => hit ?? b);
}

function jsImports(from: string, source: string, contract: VerifyContract, tree: SourceTree): Tree<Resolved[]> {
  return Effect.forEach(
    extractImportSites(source).filter((s) => s.spec !== null),
    (s) => Effect.map(resolveJs(from, s.spec!, contract.pathAliases, tree), (target) => ({ line: s.line, spec: s.spec!, modules: [s.spec!], targets: target ? [target] : [] })),
  );
}

/** The python_paths root a file lives under (longest match), and its package as dotted parts. */
function packageOf(from: string, roots: string[]): { root: string; parts: string[] } {
  const root = roots
    .filter((r) => r === "." || from.startsWith(`${r}/`))
    .sort((a, b) => b.length - a.length)[0] ?? ".";
  const rel = root === "." ? from : from.slice(root.length + 1);
  return { root, parts: path.posix.dirname(rel) === "." ? [] : path.posix.dirname(rel).split("/") };
}

function pyModuleFile(dotted: string, roots: string[], tree: SourceTree): Tree<string | null> {
  return Effect.gen(function* () {
    for (const root of roots) {
      const p = path.posix.join(root, ...dotted.split("."));
      const hit = yield* firstExisting(tree, [`${p}.py`, `${p}/__init__.py`]);
      if (hit) return hit;
    }
    return null;
  });
}

function pyImports(from: string, source: string, contract: VerifyContract, tree: SourceTree): Tree<Resolved[]> {
  const roots = contract.pythonPaths;
  return Effect.forEach(extractPythonImports(source), (imp: PythonImport) =>
    Effect.gen(function* () {
      let module = imp.module;
      let searchRoots = roots;
      if (imp.level > 0) {
        const pkg = packageOf(from, roots);
        const parts = pkg.parts.slice(0, Math.max(0, pkg.parts.length - (imp.level - 1)));
        module = [...parts, ...(imp.module ? [imp.module] : [])].join(".");
        searchRoots = [pkg.root];
      }
      const spec = imp.level > 0 ? `${".".repeat(imp.level)}${imp.module}` : imp.module;
      if (imp.names.length === 0) {
        const file = module ? yield* pyModuleFile(module, searchRoots, tree) : null;
        return { line: imp.line, spec, modules: [module], targets: file ? [file] : [] };
      }
      // from X import Y: Y may be a submodule (X/Y.py, X/Y/__init__.py) before it is a name in X.
      const modules = [module, ...imp.names.filter((n) => n !== "*").map((n) => (module ? `${module}.${n}` : n))].filter(Boolean);
      const targets: (string | null)[] = [];
      for (const n of imp.names) {
        const sub = n !== "*" ? yield* pyModuleFile(module ? `${module}.${n}` : n, searchRoots, tree) : null;
        targets.push(sub ?? (module ? yield* pyModuleFile(module, searchRoots, tree) : null));
      }
      return { line: imp.line, spec, modules, targets: [...new Set(targets.filter((t): t is string => t !== null))] };
    }),
  );
}

function importsOf(file: string, tree: SourceTree, contract: VerifyContract): Tree<Resolved[]> {
  const lang = langOf(file);
  return Effect.flatMap(tree.read(file), (source) => {
    if (!lang || source === null) return Effect.succeed([]);
    return lang === "js" ? jsImports(file, source, contract, tree) : pyImports(file, source, contract, tree);
  });
}

function moduleMatches(module: string, forbid: string, lang: Lang): boolean {
  const sep = lang === "py" ? "." : "/";
  return module === forbid || module.startsWith(`${forbid}${sep}`);
}

function layerOf(target: string, layers: VerifyLayer[]): VerifyLayer | null {
  return layers.find((l) => l.paths.some((x) => patternCoversPath(x, target))) ?? null;
}

/** Import and layer findings for imports the change adds to `changed` files. */
export function evaluateImports(contract: VerifyContract, changed: readonly string[], head: SourceTree, base: SourceTree): Tree<ImportFindings> {
  return Effect.gen(function* () {
    const findings: ImportFindings = {
      imports: contract.imports.map((r) => ({ name: r.name, why: r.why, violations: [] })),
      layers: contract.layers.filter((l) => l.mayNotImport.length > 0).map((l) => ({ name: l.name, violations: [] })),
      skipped: [],
    };
    const skipped = new Set<string>();
    for (const file of yield* Effect.filter(changed, (f) => head.has(f))) {
      const ruleIdx = contract.imports.map((r, i) => (r.files.some((x) => patternCoversPath(x, file)) ? i : -1)).filter((i) => i >= 0);
      const fromLayer = layerOf(file, contract.layers);
      const layered = fromLayer !== null && fromLayer.mayNotImport.length > 0;
      if (ruleIdx.length === 0 && !layered) continue;
      const lang = langOf(file);
      if (!lang) {
        skipped.add(file);
        continue;
      }
      const keys = (imports: Resolved[]): Set<string> => new Set(imports.flatMap((i) => [...i.modules.map((m) => `m:${m}`), ...i.targets.map((t) => `t:${t}`)]));
      const before = keys(yield* importsOf(file, base, contract));
      for (const imp of yield* importsOf(file, head, contract)) {
        for (const i of ruleIdx) {
          const rule = contract.imports[i]!;
          const hit = imp.modules.some((m) => !before.has(`m:${m}`) && rule.forbid.some((f) => moduleMatches(m, f, lang)));
          if (hit) findings.imports[i]!.violations.push({ file, line: imp.line, spec: imp.spec });
        }
        if (!layered) continue;
        for (const target of imp.targets.filter((t) => !before.has(`t:${t}`))) {
          const to = layerOf(target, contract.layers);
          if (to && fromLayer.mayNotImport.includes(to.name)) {
            findings.layers.find((l) => l.name === fromLayer.name)!.violations.push({ file, line: imp.line, spec: imp.spec, target, layer: to.name });
          }
        }
      }
    }
    findings.skipped = [...skipped].sort();
    return findings;
  });
}
