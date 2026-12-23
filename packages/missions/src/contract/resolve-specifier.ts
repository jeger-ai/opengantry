import path from "node:path";
import { Effect } from "effect";
import { type Io, jsonOf, textIfPresent } from "./contract-io.js";
import { normalizeRepoRelativePath } from "#core/posix-path.js";
import type { TsconfigPaths } from "#core/specifier.js";

// The pure classifier lives in core (ADR-0052 step 3b); this module keeps the tsconfig loader and re-exports.

function stripJsonComments(raw: string): string {
  const noBlock = raw.replace(/\/\*[\s\S]*?\*\//g, "");
  const noLine = noBlock.replace(/(^|[^:"'\\])\/\/[^\n]*/g, "$1");
  return noLine.replace(/,(\s*[}\]])/g, "$1");
}

/** Read `compilerOptions.paths` from `<repo>/tsconfig.json` (no `extends` chasing). Null when absent. */
export function loadTsconfigPaths(repoRoot: string, tsconfigRel = "tsconfig.json"): Io<TsconfigPaths | null> {
  return Effect.map(textIfPresent(path.join(repoRoot, tsconfigRel)), (text) => (text === null ? null : tsconfigPathsOf(text, tsconfigRel)));
}

function tsconfigPathsOf(text: string, tsconfigRel: string): TsconfigPaths | null {
  const parsed = jsonOf<{ compilerOptions?: { baseUrl?: string; paths?: Record<string, string[]> } }>(stripJsonComments(text));
  if (parsed === undefined) return null;
  const paths = parsed?.compilerOptions?.paths;
  if (!paths || Object.keys(paths).length === 0) return null;
  const tsconfigDir = path.posix.dirname(normalizeRepoRelativePath(tsconfigRel));
  const baseUrl = parsed?.compilerOptions?.baseUrl ?? ".";
  const baseDirRel = normalizeRepoRelativePath(path.posix.normalize(path.posix.join(tsconfigDir === "." ? "" : tsconfigDir, baseUrl)));
  return { baseDirRel: baseDirRel === "." ? "" : baseDirRel, paths };
}

/**
 * Subpath imports from `<repo>/package.json` `imports` as alias paths: `"#core/*": "./dist/packages/core/src/*"`
 * becomes `#core/*` → `packages/core/src/*`, because the build mirrors each package's `src/` under `dist/`.
 * Conditional targets (objects) are skipped. Null when the file or the field is absent.
 */
function loadPackageImportAliases(repoRoot: string): Io<TsconfigPaths | null> {
  return Effect.map(textIfPresent(path.join(repoRoot, "package.json")), (text) => (text === null ? null : packageAliasesOf(text)));
}

function packageAliasesOf(text: string): TsconfigPaths | null {
  const parsed = jsonOf<{ imports?: Record<string, unknown> } | null>(text);
  if (parsed === undefined) return null;
  const imports = parsed?.imports;
  const paths: Record<string, string[]> = {};
  for (const [pattern, target] of Object.entries(imports ?? {})) {
    if (typeof target !== "string") continue;
    paths[pattern] = [normalizeRepoRelativePath(target).replace(/^dist\//, "")];
  }
  return Object.keys(paths).length > 0 ? { baseDirRel: "", paths } : null;
}

/** Every alias an import may use: tsconfig `paths` first, then `package.json` subpath imports it does not name. */
export function loadImportAliases(repoRoot: string): Io<TsconfigPaths | null> {
  return Effect.map(Effect.all([loadTsconfigPaths(repoRoot), loadPackageImportAliases(repoRoot)]), ([ts, pkg]) => {
    if (!ts) return pkg;
    if (!pkg) return ts;
    return { baseDirRel: ts.baseDirRel, paths: { ...pkg.paths, ...ts.paths } };
  });
}
