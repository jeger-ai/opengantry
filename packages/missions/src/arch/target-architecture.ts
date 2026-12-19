import path from "node:path";
import { Effect } from "effect";
import { pathMatchesGlobPattern } from "#core/path-glob.js";
import { archLaw, countLayers, evaluateBudgets, evaluateCycles, evaluateDependencies, evaluateDuplicates, evaluateLayerImport, evaluateOwner, evaluatePatternRules, evaluateRegistry, layerForFile as coreLayerForFile, structuralLaw, type ArchLaw, type CountedFile, type DeclaredDependency, type HashedFile, type ImportEdge, type LayerCounts, type RegisteredDependency, type StructuralLaw } from "#core/law.js";
import { normalizeRepoRelativePath, toPosixRel } from "#core/posix-path.js";
import { classifySpecifier, type TsconfigPaths } from "#core/specifier.js";
import { loadImportAliases } from "../contract/resolve-specifier.js";
import crypto from "node:crypto";
import { type FsError, FsService, GitService } from "#git/services.js";
import { GXT_ERROR } from "#core/error-codes.js";
import { EXIT_CODE } from "#core/exit-codes.js";
import { refusal, type RefusalOf } from "#core/refusal.js";
import { domainSpec, walkDomainFiles } from "./domains.js";
import YAML from "yaml";
import { CLI_NAME, TARGET_ARCHITECTURE_FILENAME } from "#core/constants.js";
import {
  extractBindingsFromSnippet,
  extractImportSites,
  extractImportsWithMeta,
} from "#core/import-scanner.js";

const TARGET_ARCHITECTURE_LEGACY_SCHEMA_VERSION = "0.1.0" as const;
const TARGET_ARCHITECTURE_SCHEMA_VERSION = "0.2.0" as const;
export const TARGET_ARCHITECTURE_V3_SCHEMA_VERSION = "0.3.0" as const;
/** Structural rule kinds (ADR-0052 B2): budget, owner, registry, dependency, duplicate, cycles; `file_ceiling_lines`; `exclude`. */
const TARGET_ARCHITECTURE_V4_SCHEMA_VERSION = "0.4.0" as const;
const SUPPORTED_TARGET_ARCHITECTURE_SCHEMA_VERSIONS = [
  TARGET_ARCHITECTURE_LEGACY_SCHEMA_VERSION,
  TARGET_ARCHITECTURE_SCHEMA_VERSION,
  TARGET_ARCHITECTURE_V3_SCHEMA_VERSION,
  TARGET_ARCHITECTURE_V4_SCHEMA_VERSION,
] as const;

type TargetArchitectureSchemaVersion =
  (typeof SUPPORTED_TARGET_ARCHITECTURE_SCHEMA_VERSIONS)[number];

interface ArchLayerSpec {
  id: string;
  globs: string[];
}

interface ArchRuleBase {
  id: string;
  from_layer: string;
  applies_to?: string[];
}

interface ArchImportRule extends ArchRuleBase {
  kind: "import";
  forbid_import_layer?: string;
  forbid_specifier_substring?: string;
  forbid_resolved_path_substring?: string;
}

interface ArchPatternRule extends ArchRuleBase {
  kind: "pattern";
  forbid_pattern?: string;
  require_pattern?: string;
}

interface ArchBudgetRule extends ArchRuleBase {
  kind: "budget";
  layer: string;
  max_files?: number;
  max_lines?: number;
  max_exports?: number;
  exclude?: string[];
}
interface ArchOwnerRule extends ArchRuleBase {
  kind: "owner";
  pattern: string;
  owners: string[];
}
interface ArchRegistryRule extends ArchRuleBase {
  kind: "registry";
  patterns: string[];
  registries: string[];
}
interface ArchDependencyRule extends ArchRuleBase {
  kind: "dependency";
  registry: string;
  manifest: string;
}
interface ArchDuplicateRule extends ArchRuleBase {
  kind: "duplicate";
  between: [string, string];
  allowed?: string[];
}
interface ArchCycleRule extends ArchRuleBase {
  kind: "cycles";
}
type ArchStructuralRule = ArchBudgetRule | ArchOwnerRule | ArchRegistryRule | ArchDependencyRule | ArchDuplicateRule | ArchCycleRule;
const ARCH_STRUCTURAL_KINDS = ["budget", "owner", "registry", "dependency", "duplicate", "cycles"] as const;
export type ArchRuleSpec = ArchImportRule | ArchPatternRule | ArchStructuralRule;

export interface TargetArchitectureSpec {
  schema_version: TargetArchitectureSchemaVersion;
  domain?: string;
  scan_roots?: string[];
  /** Globs of files under the scan roots that no rule judges and no budget counts, such as tests. */
  exclude?: string[];
  languages?: string[];
  layers: ArchLayerSpec[];
  rules: ArchRuleSpec[];
  /** Per-file sanity ceiling in lines for budget-counted files (ADR-0052 B7); absent means none. */
  file_ceiling_lines?: number;
}

interface ArchBoundaryViolation {
  file: string;
  rule_id: string;
  module_specifier: string;
  bindings: string[];
  line: number;
  column: number;
}

interface ArchCheckResult {
  ok: boolean;
  violations: ArchBoundaryViolation[];
}

/** An invalid TARGET_ARCHITECTURE.yaml or ARCH_BASELINE.json (MSN-0457); exit 2, as the arch commands' boundary gave. */
type ArchSpecRefusal = RefusalOf<typeof GXT_ERROR.ARCH_SPEC_INVALID>;
const archSpecInvalid = (message: string): Effect.Effect<never, ArchSpecRefusal> =>
  Effect.fail(refusal(GXT_ERROR.ARCH_SPEC_INVALID, message, { exitCode: EXIT_CODE.USAGE }));
type Valid<A> = Effect.Effect<A, ArchSpecRefusal>;
type Arch<A> = Effect.Effect<A, ArchSpecRefusal | FsError, FsService>;
const bad = (message: string) => archSpecInvalid(`TARGET_ARCHITECTURE.yaml${message}`);

/** The spec's layers and rules as the core architecture law. */
function archLawOfSpec(spec: TargetArchitectureSpec): ArchLaw {
  return archLaw({
    layers: spec.layers,
    layerImportRules: spec.rules.filter((r): r is ArchImportRule => r.kind === "import"),
    patternRules: spec.rules.filter((r): r is ArchPatternRule => r.kind === "pattern"),
  });
}

export function layerForFile(spec: TargetArchitectureSpec, repoRel: string): string {
  return coreLayerForFile(archLawOfSpec(spec), repoRel);
}

/** The source file an import names, for layer membership: relative and alias specifiers resolve, `.js` reads as `.ts`. */
function resolveImportTarget(file: string, spec: string, aliases: TsconfigPaths | null): string | null {
  const classified = classifySpecifier(spec, file, aliases);
  if (classified.kind !== "relative" && classified.kind !== "alias") return null;
  const target = classified.resolvedRepoRel;
  if (target.endsWith(".js")) return `${target.slice(0, -3)}.ts`;
  return target.endsWith(".ts") ? target : `${target}.ts`;
}

function parseOptionalCount(raw: unknown, where: string): Valid<number | undefined> {
  if (raw === undefined) return Effect.succeed(undefined);
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 0) return bad(`: ${where} must be a non-negative integer`);
  return Effect.succeed(raw);
}

function requireString(r: Record<string, unknown>, key: string, where: string): Valid<string> {
  const v = r[key];
  if (typeof v !== "string" || !v.trim()) return bad(`: ${where}.${key} required`);
  return Effect.succeed(v.trim());
}

/** Structural rules (schema 0.4.0): an explicit `kind` selects the fields; unknown keys are not checked here. */
function parseStructuralRule(r: Record<string, unknown>, index: number, id: string): Valid<ArchStructuralRule> {
  return Effect.gen(function* () {
    const where = `rules[${String(index)}] "${id}"`;
    const appliesTo = yield* parseStringArrayField(r.applies_to, "applies_to");
    const base = { id, from_layer: typeof r.from_layer === "string" ? r.from_layer : "*", ...(appliesTo ? { applies_to: appliesTo } : {}) };
    switch (r.kind) {
      case "budget": {
        const exclude = yield* parseStringArrayField(r.exclude, "exclude");
        return {
          ...base,
          kind: "budget",
          layer: yield* requireString(r, "layer", where),
          max_files: yield* parseOptionalCount(r.max_files, `${where}.max_files`),
          max_lines: yield* parseOptionalCount(r.max_lines, `${where}.max_lines`),
          max_exports: yield* parseOptionalCount(r.max_exports, `${where}.max_exports`),
          ...(exclude ? { exclude } : {}),
        };
      }
      case "owner":
        return { ...base, kind: "owner", pattern: yield* requireString(r, "pattern", where), owners: (yield* parseStringArrayField(r.owners, "owners", { required: true }))! };
      case "registry": {
        const patterns = yield* parseStringArrayField(r.patterns, "patterns");
        const registries = yield* parseStringArrayField(r.registries, "registries");
        if (!patterns?.length) return yield* bad(`: ${where}.patterns required`);
        if (!registries?.length) return yield* bad(`: ${where}.registries required`);
        return { ...base, kind: "registry", patterns, registries };
      }
      case "dependency":
        return { ...base, kind: "dependency", registry: yield* requireString(r, "registry", where), manifest: typeof r.manifest === "string" ? r.manifest : "package.json" };
      case "duplicate": {
        const between = (yield* parseStringArrayField(r.between, "between", { required: true }))!;
        if (between.length !== 2) return yield* bad(`: ${where}.between must name two directory prefixes`);
        const allowed = yield* parseStringArrayField(r.allowed, "allowed");
        return { ...base, kind: "duplicate", between: [between[0]!, between[1]!], ...(allowed ? { allowed } : {}) };
      }
      case "cycles":
        return { ...base, kind: "cycles" };
      default:
        return yield* bad(`: ${where} has unknown kind ${String(r.kind)}`);
    }
  });
}

function parseSchemaVersion(raw: unknown): Valid<TargetArchitectureSchemaVersion> {
  if (typeof raw !== "string") return bad(": schema_version must be a string");
  if (!SUPPORTED_TARGET_ARCHITECTURE_SCHEMA_VERSIONS.includes(raw as TargetArchitectureSchemaVersion)) {
    return bad(`: unsupported schema_version (supported: ${SUPPORTED_TARGET_ARCHITECTURE_SCHEMA_VERSIONS.join(", ")})`);
  }
  return Effect.succeed(raw as TargetArchitectureSchemaVersion);
}

function parseStringArrayField(raw: unknown, field: string, opts: { required?: boolean } = {}): Valid<string[] | undefined> {
  if (raw === undefined) return opts.required ? bad(`: ${field} required`) : Effect.succeed(undefined);
  if (!Array.isArray(raw) || raw.some((v) => typeof v !== "string")) return bad(`: ${field} must be a string array`);
  return Effect.succeed(raw.map(String));
}

export function resolveArchScanRoots(
  spec: TargetArchitectureSpec,
  manifestTmvcRoots?: readonly string[],
): string[] {
  if (spec.scan_roots && spec.scan_roots.length > 0) {
    return spec.scan_roots.map((root) => {
      const norm = normalizeRepoRelativePath(root);
      if (norm.includes("*")) return norm;
      return `${norm.replace(/\/$/, "")}/**`;
    });
  }
  const fromLayers = spec.layers.flatMap((layer) => layer.globs.map(normalizeRepoRelativePath));
  if (fromLayers.length > 0) return fromLayers;
  if (manifestTmvcRoots && manifestTmvcRoots.length > 0) {
    return manifestTmvcRoots.map((root) => {
      const norm = normalizeRepoRelativePath(root);
      return norm.endsWith("/**") ? norm : `${norm.replace(/\/$/, "")}/**`;
    });
  }
  return [];
}

function resolveArchLanguages(spec: TargetArchitectureSpec): string[] {
  if (spec.languages && spec.languages.length > 0) return spec.languages;
  return ["typescript"];
}

export function fileMatchesScanRoots(repoRel: string, scanRoots: readonly string[], exclude: readonly string[] = []): boolean {
  const norm = normalizeRepoRelativePath(repoRel);
  return scanRoots.some((root) => pathMatchesGlobPattern(norm, root)) && !exclude.some((glob) => pathMatchesGlobPattern(norm, normalizeRepoRelativePath(glob)));
}


function adapterSupportsImportRules(spec: TargetArchitectureSpec): Valid<boolean> {
  // eslint-disable-next-line no-restricted-syntax -- refusal-ok: an unknown domain judges imports as code does, as before
  return Effect.map(Effect.catch(domainSpec(spec.domain ?? "code"), () => domainSpec("code")), (d) => d.importRules);
}




function fileMatchesLanguage(repoRel: string, languages: readonly string[], domain?: string): boolean {
  const norm = normalizeRepoRelativePath(repoRel).toLowerCase();
  if (domain === "content") {
    return /\.(md|html|htm|txt|json)$/i.test(norm);
  }
  if (languages.includes("typescript") && /\.tsx?$/i.test(norm)) return true;
  return false;
}

function presentString(raw: unknown): string | undefined {
  if (raw == null) return undefined;
  return String(raw);
}

function parseArchRule(rule: unknown, index: number): Valid<ArchRuleSpec> {
  if (rule == null || typeof rule !== "object") return bad(`: rules[${String(index)}] invalid`);
  const r = rule as Record<string, unknown>;
  const id = typeof r.id === "string" && r.id.trim() ? r.id.trim() : "(missing id)";
  if (typeof r.id !== "string" || !r.id.trim()) return bad(`: rules[${String(index)}].id required`);
  if (typeof r.kind === "string" && (ARCH_STRUCTURAL_KINDS as readonly string[]).includes(r.kind)) {
    return parseStructuralRule(r, index, id);
  }
  return parseImportOrPatternRule(r, index, id);
}

/** Import and pattern rules (schemas 0.1.0 to 0.3.0 and unchanged in 0.4.0): the kind is inferred from the fields. */
function parseImportOrPatternRule(r: Record<string, unknown>, index: number, id: string): Valid<ArchImportRule | ArchPatternRule> {
  return Effect.gen(function* () {
    if (typeof r.from_layer !== "string") return yield* bad(`: rules[${String(index)}].from_layer required`);
    const appliesTo = yield* parseStringArrayField(r.applies_to, "applies_to");
    const forbidImportLayer = presentString(r.forbid_import_layer);
    const forbidSpecifier = presentString(r.forbid_specifier_substring);
    const forbidResolved = presentString(r.forbid_resolved_path_substring);
    const forbidPattern = presentString(r.forbid_pattern);
    const requirePattern = presentString(r.require_pattern);
    const importRule = [forbidImportLayer, forbidSpecifier, forbidResolved].some((value) => value != null);
    const patternRule = [forbidPattern, requirePattern].some((value) => value != null);
    if (importRule && patternRule) {
      return yield* bad(
        `: rules[${String(index)}] "${id}" sets both import fields and pattern fields. Split this mixed rule into two distinct YAML entries, one import rule and one pattern rule.`,
      );
    }
    if (!importRule && !patternRule) {
      return yield* bad(
        `: rules[${String(index)}] "${id}" sets neither import fields (forbid_import_layer, forbid_specifier_substring, forbid_resolved_path_substring) nor pattern fields (forbid_pattern, require_pattern).`,
      );
    }
    const base = {
      id,
      from_layer: String(r.from_layer),
      ...(appliesTo ? { applies_to: appliesTo } : {}),
    };
    if (importRule) {
      return {
        ...base,
        kind: "import",
        ...(forbidImportLayer != null ? { forbid_import_layer: forbidImportLayer } : {}),
        ...(forbidSpecifier != null ? { forbid_specifier_substring: forbidSpecifier } : {}),
        ...(forbidResolved != null ? { forbid_resolved_path_substring: forbidResolved } : {}),
      } satisfies ArchImportRule;
    }
    return {
      ...base,
      kind: "pattern",
      ...(forbidPattern != null ? { forbid_pattern: forbidPattern } : {}),
      ...(requirePattern != null ? { require_pattern: requirePattern } : {}),
    } satisfies ArchPatternRule;
  });
}

function parseLayer(layer: unknown, i: number): Valid<ArchLayerSpec> {
  if (layer == null || typeof layer !== "object") return bad(`: layers[${String(i)}] invalid`);
  const l = layer as Record<string, unknown>;
  if (typeof l.id !== "string" || !l.id.trim()) return bad(`: layers[${String(i)}].id required`);
  if (!Array.isArray(l.globs) || l.globs.some((g) => typeof g !== "string")) return bad(`: layers[${String(i)}].globs invalid`);
  return Effect.succeed({ id: l.id.trim(), globs: l.globs.map(String) });
}

/** A parsed TARGET_ARCHITECTURE.yaml, validated; the first problem refuses GXT_ARCH_SPEC_INVALID (MSN-0457). */
export function validateTargetArchitecture(raw: unknown): Valid<TargetArchitectureSpec> {
  return Effect.gen(function* () {
    if (raw == null || typeof raw !== "object") return yield* archSpecInvalid("TARGET_ARCHITECTURE.yaml must be a mapping");
    const o = raw as Record<string, unknown>;
    const schema_version = yield* parseSchemaVersion(o.schema_version);
    if (!Array.isArray(o.layers) || o.layers.length === 0) return yield* bad(": layers must be a non-empty array");
    if (!Array.isArray(o.rules)) return yield* bad(": rules must be an array");
    const scan_roots = yield* parseStringArrayField(o.scan_roots, "scan_roots");
    const exclude = yield* parseStringArrayField(o.exclude, "exclude");
    const languages = yield* parseStringArrayField(o.languages, "languages");
    const domain = typeof o.domain === "string" ? o.domain.trim() : undefined;
    const layers = yield* Effect.forEach(o.layers as unknown[], parseLayer);
    const rules = yield* Effect.forEach(o.rules as unknown[], parseArchRule);
    const file_ceiling_lines = yield* parseOptionalCount(o.file_ceiling_lines, "file_ceiling_lines");
    return {
      schema_version,
      ...(domain ? { domain } : {}),
      ...(scan_roots ? { scan_roots } : {}),
      ...(exclude ? { exclude } : {}),
      ...(languages ? { languages } : {}),
      layers,
      rules,
      ...(file_ceiling_lines !== undefined ? { file_ceiling_lines } : {}),
    };
  });
}

/** TARGET_ARCHITECTURE.yaml at the repository root, validated; missing or invalid refuses GXT_ARCH_SPEC_INVALID. */
export function loadTargetArchitecture(repoRoot: string): Arch<TargetArchitectureSpec> {
  return Effect.gen(function* () {
    const fsys = yield* FsService;
    const abs = path.join(repoRoot, TARGET_ARCHITECTURE_FILENAME);
    if ((yield* fsys.stat(abs, { follow: true })) === null) return yield* archSpecInvalid(`${TARGET_ARCHITECTURE_FILENAME} missing at repository root`);
    const text = yield* fsys.readText(abs);
    // A YAML syntax error stays the parser's own error (a defect), as it was.
    return yield* validateTargetArchitecture(yield* Effect.sync(() => YAML.parse(text) as unknown));
  });
}

/** The file's text, or null when nothing is there. */
const textIfPresent = (abs: string): Effect.Effect<string | null, FsError, FsService> =>
  Effect.gen(function* () {
    const fsys = yield* FsService;
    return (yield* fsys.stat(abs, { follow: true })) === null ? null : yield* fsys.readText(abs);
  });

export function checkArchBoundariesForFiles(
  spec: TargetArchitectureSpec,
  repoRoot: string,
  files: readonly string[],
  options: { manifestTmvcRoots?: readonly string[] } = {},
): Arch<ArchCheckResult> {
  return Effect.gen(function* () {
    const violations: ArchBoundaryViolation[] = [];
    const root = path.resolve(repoRoot);
    const scanRoots = resolveArchScanRoots(spec, options.manifestTmvcRoots);
    const languages = resolveArchLanguages(spec);
    const evaluateImports = yield* adapterSupportsImportRules(spec);
    const arch = archLawOfSpec(spec);
    const structural = yield* structuralLawOfSpec(spec, root);
    const inScan = (rel: string): boolean => fileMatchesScanRoots(rel, scanRoots, spec.exclude);
    const aliases = evaluateImports ? yield* loadImportAliases(root) : null;

    for (const file of files) {
      const abs = path.isAbsolute(file) ? path.resolve(file) : path.join(root, file);
      const repoRel = toPosixRel(root, abs);
      if (!inScan(repoRel)) continue;
      if (!fileMatchesLanguage(repoRel, languages, spec.domain)) continue;
      const src = yield* textIfPresent(abs);
      if (src === null) continue;

      violations.push(...evaluatePatternRules(arch, repoRel, src, inScan));
      violations.push(...evaluateOwner(structural, repoRel, src, inScan));
      violations.push(...evaluateRegistry(structural, repoRel, src, inScan));

      if (!evaluateImports) continue;

      for (const imp of extractImportsWithMeta(src)) {
        violations.push(
          ...evaluateLayerImport(arch, repoRel, {
            spec: imp.spec,
            line: imp.line,
            column: imp.column,
            bindings: extractBindingsFromSnippet(imp.snippet),
            resolved: resolveImportTarget(repoRel, imp.spec, aliases),
          }),
        );
      }
    }

    return { ok: violations.length === 0, violations };
  });
}

const ARCH_BASELINE_FILENAME = "ARCH_BASELINE.json" as const;
const ARCH_BASELINE_SCHEMA = "opengantry.arch-baseline.v1" as const;

interface ArchBaseline {
  schema: typeof ARCH_BASELINE_SCHEMA;
  commit: string;
  file_ceiling_lines: number | null;
  layers: Record<string, LayerCounts>;
}

function registryEntries(repoRoot: string, registryRel: string): Arch<Record<string, unknown>[]> {
  return Effect.gen(function* () {
    const text = yield* textIfPresent(path.join(repoRoot, registryRel));
    if (text === null) return yield* bad(`: registry ${registryRel} not found`);
    const doc = (yield* Effect.sync(() => YAML.parse(text))) as { entries?: Record<string, unknown>[] };
    return (doc.entries ?? []).filter((e) => typeof e.name === "string");
  });
}

/** Registered names of a registry file: every entry name plus the last segment of a multi-word name. */
function registryNames(repoRoot: string, registryRel: string): Arch<string[]> {
  return Effect.map(registryEntries(repoRoot, registryRel), (entries) => {
    const names: string[] = [];
    for (const e of entries) {
      const name = e.name as string;
      names.push(name);
      const last = name.split(" ").pop();
      if (last && last !== name) names.push(last);
    }
    return names;
  });
}

/** The dependency registry's entries with the scope and range they record. */
function registeredDependencies(repoRoot: string, registryRel: string): Arch<RegisteredDependency[]> {
  return Effect.map(registryEntries(repoRoot, registryRel), (entries) =>
    entries.map((e) => ({
      name: e.name as string,
      ...(e.scope === "runtime" || e.scope === "dev" ? { scope: e.scope } : {}),
      ...(typeof e.range === "string" ? { range: e.range } : {}),
    })),
  );
}

/** The spec's structural rules as the core structural law, with registries resolved to names. */
function structuralLawOfSpec(spec: TargetArchitectureSpec, repoRoot: string): Arch<StructuralLaw> {
  return Effect.gen(function* () {
    const law = structuralLaw({ fileCeilingLines: spec.file_ceiling_lines ?? null });
    for (const rule of spec.rules) {
      switch (rule.kind) {
        case "budget":
          law.budgetRules.push({ id: rule.id, layer: rule.layer, max_files: rule.max_files, max_lines: rule.max_lines, max_exports: rule.max_exports, exclude: rule.exclude });
          break;
        case "owner":
          law.ownerRules.push({ id: rule.id, pattern: rule.pattern, owners: rule.owners, applies_to: rule.applies_to });
          break;
        case "registry": {
          const names = (yield* Effect.forEach(rule.registries, (r) => registryNames(repoRoot, r))).flat();
          law.registryRules.push({ id: rule.id, patterns: rule.patterns, registries: rule.registries, names, applies_to: rule.applies_to });
          break;
        }
        case "dependency":
          law.dependencyRules.push({ id: rule.id, registry: rule.registry, manifest: rule.manifest, registered: yield* registeredDependencies(repoRoot, rule.registry) });
          break;
        case "duplicate":
          law.duplicateRules.push({ id: rule.id, between: rule.between, allowed: rule.allowed });
          break;
        case "cycles":
          law.cycleRules.push({ id: rule.id });
          break;
        default:
          break;
      }
    }
    return law;
  });
}

function countedFiles(repoRoot: string, spec: TargetArchitectureSpec, files: readonly string[]): Arch<CountedFile[]> {
  return Effect.gen(function* () {
    const scanRoots = resolveArchScanRoots(spec);
    const languages = resolveArchLanguages(spec);
    const out: CountedFile[] = [];
    for (const file of files) {
      const abs = path.isAbsolute(file) ? path.resolve(file) : path.join(repoRoot, file);
      const rel = toPosixRel(repoRoot, abs);
      if (!fileMatchesScanRoots(rel, scanRoots, spec.exclude) || !fileMatchesLanguage(rel, languages, spec.domain)) continue;
      const body = yield* textIfPresent(abs);
      if (body !== null) out.push({ path: rel, body });
    }
    return out.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  });
}

function readArchBaseline(repoRoot: string): Arch<ArchBaseline | null> {
  return Effect.gen(function* () {
    const text = yield* textIfPresent(path.join(repoRoot, ARCH_BASELINE_FILENAME));
    if (text === null) return null;
    const parsed = (yield* Effect.sync(() => JSON.parse(text))) as Partial<ArchBaseline>;
    if (parsed.schema !== ARCH_BASELINE_SCHEMA || typeof parsed.layers !== "object" || parsed.layers === null) {
      return yield* archSpecInvalid(`${ARCH_BASELINE_FILENAME}: expected schema ${ARCH_BASELINE_SCHEMA} with a layers map`);
    }
    return parsed as ArchBaseline;
  });
}

function hashedFilesUnder(repoRoot: string, prefixes: readonly string[]): Arch<HashedFile[]> {
  return Effect.gen(function* () {
    const fsys = yield* FsService;
    const out: HashedFile[] = [];
    const walk = (abs: string): Effect.Effect<void, FsError> =>
      Effect.gen(function* () {
        if ((yield* fsys.stat(abs, { follow: true })) === null) return;
        for (const name of yield* fsys.readDirectory(abs)) {
          const child = path.join(abs, name);
          const kind = yield* fsys.stat(child);
          if (kind === "directory") {
            if (name === "node_modules" || name === ".git") continue;
            yield* walk(child);
          } else if (kind === "file") {
            out.push({ path: toPosixRel(repoRoot, child), sha256: crypto.createHash("sha256").update(yield* fsys.readBytes(child)).digest("hex") });
          }
        }
      });
    for (const prefix of prefixes) yield* walk(path.join(repoRoot, prefix));
    return out;
  });
}

function declaredDependencies(repoRoot: string, manifestRel: string): Arch<DeclaredDependency[]> {
  return Effect.gen(function* () {
    const text = yield* textIfPresent(path.join(repoRoot, manifestRel));
    if (text === null) return [];
    const pkg = (yield* Effect.sync(() => JSON.parse(text))) as { dependencies?: Record<string, string>; devDependencies?: Record<string, string> };
    return [
      ...Object.entries(pkg.dependencies ?? {}).map(([name, range]) => ({ name, scope: "runtime" as const, range })),
      ...Object.entries(pkg.devDependencies ?? {}).map(([name, range]) => ({ name, scope: "dev" as const, range })),
    ];
  });
}

/** Runtime import edges among the counted files: static imports and re-exports, alias-aware; `import type` is not an edge. */
function runtimeImportEdges(repoRoot: string, counted: readonly CountedFile[]): Arch<ImportEdge[]> {
  return Effect.map(loadImportAliases(repoRoot), (aliases) => importEdgesOf(counted, aliases));
}

function importEdgesOf(counted: readonly CountedFile[], aliases: TsconfigPaths | null): ImportEdge[] {
  const paths = new Set(counted.map((f) => f.path));
  const edges: ImportEdge[] = [];
  for (const f of counted) {
    for (const site of extractImportSites(f.body)) {
      if ((site.kind !== "static" && site.kind !== "export_from") || !site.spec || /^(?:import|export)\s+type\b/.test(site.snippet)) continue;
      const to = resolveImportTarget(f.path, site.spec, aliases);
      if (to && paths.has(to)) edges.push({ from: f.path, to });
    }
  }
  return edges;
}

/**
 * Whole-tree structural checks (ADR-0052 B2): budgets against ARCH_BASELINE.json, runtime import cycles, declared
 * dependencies against their registry, and byte-identical files between two trees. Runs when `gantry arch check`
 * walks the scan roots itself; a partial file list cannot be judged for shape.
 */
export function checkArchStructure(spec: TargetArchitectureSpec, repoRoot: string, files: readonly string[]): Arch<ArchCheckResult> {
  return Effect.gen(function* () {
    const structural = yield* structuralLawOfSpec(spec, repoRoot);
    const arch = archLawOfSpec(spec);
    const violations: ArchBoundaryViolation[] = [];
    const counted = structural.budgetRules.length > 0 || structural.cycleRules.length > 0 ? yield* countedFiles(repoRoot, spec, files) : [];
    if (structural.budgetRules.length > 0) {
      const baseline = yield* readArchBaseline(repoRoot);
      violations.push(...evaluateBudgets(structural, arch, counted, baseline?.layers ?? {}));
    }
    if (structural.cycleRules.length > 0) violations.push(...evaluateCycles(structural, yield* runtimeImportEdges(repoRoot, counted)));
    for (const rule of structural.dependencyRules) {
      violations.push(...evaluateDependencies({ ...structural, dependencyRules: [rule] }, yield* declaredDependencies(repoRoot, rule.manifest)));
    }
    for (const rule of structural.duplicateRules) {
      violations.push(...evaluateDuplicates({ ...structural, duplicateRules: [rule] }, yield* hashedFilesUnder(repoRoot, rule.between)));
    }
    return { ok: violations.length === 0, violations };
  });
}

export interface RatchetResult {
  written: boolean;
  path: string;
  /** Layers whose counts rose above the previous baseline. Empty when the ratchet only lowered or kept counts. */
  raised: string[];
  layers: Record<string, LayerCounts>;
}

/**
 * Record the current per-layer counts as ARCH_BASELINE.json (ADR-0052 B4). Lower-only: a layer that grew is
 * refused unless `allowRaise`, which only a Planner mission passes. Counts use each layer's budget-rule excludes.
 */
export function ratchetArchBaseline(
  spec: TargetArchitectureSpec,
  repoRoot: string,
  files: readonly string[],
  allowRaise: boolean,
): Effect.Effect<RatchetResult, ArchSpecRefusal | FsError, FsService | GitService> {
  return Effect.gen(function* () {
    const fsys = yield* FsService;
    const git = yield* GitService;
    const structural = yield* structuralLawOfSpec(spec, repoRoot);
    const arch = archLawOfSpec(spec);
    const counted = yield* countedFiles(repoRoot, spec, files);
    const layers: Record<string, LayerCounts> = {};
    for (const layer of spec.layers) {
      const rule = structural.budgetRules.find((r) => r.layer === layer.id);
      layers[layer.id] = countLayers(arch, counted, rule?.exclude ?? [])[layer.id] ?? { files: 0, lines: 0, exports: 0 };
    }
    const previous = yield* readArchBaseline(repoRoot);
    const raised: string[] = [];
    for (const [id, now] of Object.entries(layers)) {
      const was = previous?.layers[id];
      if (was && (now.files > was.files || now.lines > was.lines || now.exports > was.exports)) raised.push(id);
    }
    const target = path.join(repoRoot, ARCH_BASELINE_FILENAME);
    if (raised.length > 0 && !allowRaise) return { written: false, path: target, raised, layers };
    // eslint-disable-next-line no-restricted-syntax -- refusal-ok: no HEAD (or a broken git) records an empty commit, as before
    const head = yield* Effect.orElseSucceed(git.run(repoRoot, ["rev-parse", "HEAD"]), () => ({ ok: false, stdout: "" }));
    const baseline: ArchBaseline = {
      schema: ARCH_BASELINE_SCHEMA,
      commit: head.ok ? head.stdout.trim() : "",
      file_ceiling_lines: spec.file_ceiling_lines ?? null,
      layers,
    };
    yield* fsys.writeAtomic(target, `${JSON.stringify(baseline, null, 2)}\n`);
    return { written: true, path: target, raised, layers };
  });
}

export function runArchCheck(
  repoRoot: string,
  files: readonly string[],
  options: { manifestTmvcRoots?: readonly string[]; wholeTree?: boolean } = {},
): Arch<ArchCheckResult> {
  return Effect.gen(function* () {
    const spec = yield* loadTargetArchitecture(repoRoot);
    const absFiles = files.map((f) => (path.isAbsolute(f) ? f : path.join(repoRoot, f.replace(/\\/g, path.sep))));
    const boundaries = yield* checkArchBoundariesForFiles(spec, repoRoot, absFiles, options);
    if (!options.wholeTree) return boundaries;
    const structure = yield* checkArchStructure(spec, repoRoot, absFiles);
    const violations = [...boundaries.violations, ...structure.violations];
    return { ok: violations.length === 0, violations };
  });
}

export function formatArchCheckHuman(result: ArchCheckResult): string {
  if (result.ok) return `${CLI_NAME} arch check: OK`;
  const lines = result.violations.map(
    (v) => `${v.file}:${String(v.line)}:${String(v.column)} ${v.rule_id} ${v.module_specifier}`,
  );
  return [`${CLI_NAME} arch check: ${String(result.violations.length)} violation(s)`, ...lines].join("\n");
}

export function walkPerimeterFiles(repoRoot: string, spec: TargetArchitectureSpec): Arch<string[]> {
  return Effect.gen(function* () {
    const scanRoots = resolveArchScanRoots(spec);
    const all = yield* walkDomainFiles(repoRoot, (yield* domainSpec(spec.domain ?? "code")).extensions);
    return all.filter((abs) => fileMatchesScanRoots(toPosixRel(repoRoot, abs), scanRoots, spec.exclude));
  });
}
