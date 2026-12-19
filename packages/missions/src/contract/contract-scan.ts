import path from "node:path";
import { Effect } from "effect";
import { EXIT_CODE } from "#core/exit-codes.js";
import { refusal, type RefusalOf } from "#core/refusal.js";
import { type FsError, FsService, GitService } from "#git/services.js";
import { exists, type Io } from "./contract-io.js";
import { toPosixRel, normalizeRepoRelativePath } from "#core/posix-path.js";
import { CLI_NAME } from "#core/constants.js";
import { GXT_ERROR, type GxtErrorCode } from "#core/error-codes.js";
import { extractImportSites } from "#core/import-scanner.js";
import { evaluateImportSite, law } from "#core/law.js";
import type { ContractImportViolation, ContractViolationKind, EffectiveScope } from "#core/contract-types.js";
import { classifySpecifier, type TsconfigPaths } from "#core/specifier.js";
import { loadTsconfigPaths } from "./resolve-specifier.js";

const SOURCE_EXT = new Set([".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"]);
const SKIP_DIRS = new Set(["node_modules", "dist", "build", "coverage"]);

function isScannableSource(fileRel: string): boolean {
  const ext = path.extname(fileRel).toLowerCase();
  return SOURCE_EXT.has(ext) && !fileRel.endsWith(".d.ts");
}

function walkSources(repoRoot: string, absRoot: string, out: string[]): Io<void> {
  return Effect.gen(function* () {
    const fsys = yield* FsService;
    const kind = yield* fsys.stat(absRoot, { follow: true });
    if (kind === "file") {
      if (isScannableSource(absRoot)) out.push(toPosixRel(repoRoot, absRoot));
      return;
    }
    if (kind !== "directory") return;
    for (const name of yield* fsys.readDirectory(absRoot)) {
      const child = path.join(absRoot, name);
      const childKind = yield* fsys.stat(child);
      if (childKind === "directory") {
        if (SKIP_DIRS.has(name) || name.startsWith(".")) continue;
        yield* walkSources(repoRoot, child, out);
      } else if (childKind === "file" && isScannableSource(name)) {
        out.push(toPosixRel(repoRoot, child));
      }
    }
  });
}

/** Repo-relative source files under the effective TMVC roots (sorted, deduped). */
export function listSourcesUnderRoots(repoRoot: string, roots: readonly string[]): Io<string[]> {
  return Effect.gen(function* () {
    const out: string[] = [];
    for (const root of roots) yield* walkSources(repoRoot, path.join(repoRoot, root), out);
    return [...new Set(out)].sort();
  });
}

/** A failed git read refuses GXT_VERIFY_GIT_FAILED (exit 2; MSN-0458 owner decision), never an empty scan. */
const gitFailed = (message: string) => Effect.fail(refusal(GXT_ERROR.VERIFY_GIT_FAILED, message, { exitCode: EXIT_CODE.USAGE }));
type Scan<A> = Effect.Effect<A, FsError | RefusalOf<typeof GXT_ERROR.VERIFY_GIT_FAILED>, FsService | GitService>;

function addGitNames(repoRoot: string, args: string[], out: Set<string>): Scan<void> {
  return Effect.gen(function* () {
    const git = yield* GitService;
    // eslint-disable-next-line no-restricted-syntax -- refusal-ok: a failed listing is the git refusal, with git's message
    const text = yield* Effect.catch(git.output(repoRoot, [...args, "--"]), (e) => gitFailed(e.message));
    for (const line of text.split(/\r?\n/)) if (line.trim()) out.add(line.trim());
  });
}

/**
 * Dirty sources: `git diff --name-only HEAD` ∪ untracked; on an unborn branch (no HEAD) the index stands in for the diff.
 * Any other failed read refuses, never an empty scan (MSN-0393). Every argv ends with `--`. Missing/deleted paths are dropped.
 */
export function listChangedSourceFiles(repoRoot: string): Scan<string[]> {
  return Effect.gen(function* () {
    const git = yield* GitService;
    const out = new Set<string>();
    // eslint-disable-next-line no-restricted-syntax -- refusal-ok: git that did not run reads as a failed rev-parse
    const head = yield* Effect.catch(git.run(repoRoot, ["rev-parse", "--verify", "-q", "HEAD"]), (e) => Effect.succeed({ ok: false, status: -1, stdout: "", stderr: e.message }));
    if (!head.ok && (head.status !== 1 || head.stdout.trim())) return yield* gitFailed(`${CLI_NAME}: git rev-parse --verify HEAD failed: ${head.stderr.trim() || `exit ${String(head.status)}`}`);
    yield* addGitNames(repoRoot, head.ok ? ["diff", "--name-only", "HEAD"] : ["ls-files", "--cached"], out);
    yield* addGitNames(repoRoot, ["ls-files", "--others", "--exclude-standard"], out);
    const present = yield* Effect.filter([...out], (rel) => (isScannableSource(rel) ? exists(path.join(repoRoot, rel)) : Effect.succeed(false)));
    return [...present].sort();
  });
}

export function contractViolationCode(kind: ContractViolationKind): GxtErrorCode {
  switch (kind) {
    case "banned":
      return GXT_ERROR.CONTRACT_IMPORT_BANNED;
    case "unlisted":
      return GXT_ERROR.CONTRACT_IMPORT_UNLISTED;
    case "dynamic":
      return GXT_ERROR.CONTRACT_IMPORT_DYNAMIC;
    case "scope_escape":
      return GXT_ERROR.CONTRACT_SCOPE_ESCAPE;
    default: {
      const _exhaustive: never = kind;
      return _exhaustive;
    }
  }
}

/** The contract's effective scope as a law: its path law plus the import discipline core judges each site against. */
function lawOfScope(scope: EffectiveScope) {
  return law({
    paths: scope.law,
    allowedImports: scope.allowedImports,
    bannedImports: scope.bannedImports,
    allowDynamicSpecifiers: scope.allowDynamicSpecifiers,
    strictRelativeImports: scope.strictRelativeImports,
  });
}

/** Scan a single source file's import sites against the effective scope. */
function scanFileImports(repoRoot: string, fileRel: string, scope: EffectiveScope, ts: TsconfigPaths | null): Io<ContractImportViolation[]> {
  return Effect.gen(function* () {
    const fsys = yield* FsService;
    const abs = path.join(repoRoot, fileRel);
    if ((yield* fsys.stat(abs, { follow: true })) !== "file") return [];
    const norm = normalizeRepoRelativePath(fileRel);
    const scopeLaw = lawOfScope(scope);
    const out: ContractImportViolation[] = [];
    for (const site of extractImportSites(yield* fsys.readText(abs))) {
      const classified = site.spec === null ? null : classifySpecifier(site.spec, norm, ts);
      const v = evaluateImportSite(scopeLaw, norm, site, classified);
      if (v) out.push(v);
    }
    return out;
  });
}

interface ScanContractImportsOptions {
  /** Explicit repo-relative files; defaults to every source file under the effective TMVC roots. */
  files?: readonly string[];
}

/**
 * Import-site scan for the effective cage: banned / unlisted bare specifiers, non-literal dynamic
 * specifiers, and relative or alias imports resolving into forbidden zones (or outside TMVC when
 * `strict_relative_imports`). Deterministic ordering by file, line, column.
 */
export function scanContractImports(repoRoot: string, scope: EffectiveScope, options: ScanContractImportsOptions = {}): Scan<ContractImportViolation[]> {
  return Effect.gen(function* () {
    const files = options.files
      ? [...new Set(options.files.map(normalizeRepoRelativePath))].filter(isScannableSource).sort()
      : scope.tmvcRoots.length > 0
        ? yield* listSourcesUnderRoots(repoRoot, scope.tmvcRoots)
        : yield* listChangedSourceFiles(repoRoot);
    const ts = yield* loadTsconfigPaths(repoRoot);
    const out: ContractImportViolation[] = [];
    for (const file of files) out.push(...(yield* scanFileImports(repoRoot, file, scope, ts)));
    return out.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.column - b.column);
  });
}

export function formatContractViolation(v: ContractImportViolation): string {
  return `[${contractViolationCode(v.kind)}] ${v.file}:${v.line}:${v.column} ${v.detail}`;
}
