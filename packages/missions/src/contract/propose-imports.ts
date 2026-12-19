import { normalizeRepoRelativePath } from "#core/posix-path.js";
import path from "node:path";
import { Effect } from "effect";
import { importMatchesBan, isBuiltinSpecifier } from "#core/specifier.js";
import { FsService } from "#git/services.js";
import { exists, type Io, jsonOf, textIfPresent } from "./contract-io.js";
import { layerForFile, loadTargetArchitecture, type TargetArchitectureSpec } from "../arch/target-architecture.js";
import { extractImportSites } from "#core/import-scanner.js";
import { listSourcesUnderRoots } from "./contract-scan.js";
import type { OrgPolicyBundle } from "#plane/policy-types.js";

interface WorkspacePackage {
  name: string;
  dir: string;
}

function tryLoadArch(root: string): Io<TargetArchitectureSpec | null> {
  // eslint-disable-next-line no-restricted-syntax -- refusal-ok: no or an invalid TARGET_ARCHITECTURE.yaml proposes no arch bans, as before
  return Effect.orElseSucceed(loadTargetArchitecture(root), () => null);
}

function expandWorkspaceGlob(root: string, glob: string): Io<string[]> {
  return Effect.gen(function* () {
    const fsys = yield* FsService;
    const trimmed = glob.replace(/\/\*$/, "").replace(/\/\*\*$/, "");
    const abs = path.join(root, trimmed);
    if ((yield* fsys.stat(abs, { follow: true })) !== "directory") return [];
    const out: string[] = [];
    for (const name of yield* fsys.readDirectory(abs)) {
      if ((yield* fsys.stat(path.join(abs, name))) !== "directory") continue;
      if (yield* exists(path.join(abs, name, "package.json"))) out.push(path.posix.join(normalizeRepoRelativePath(trimmed), name));
    }
    return out;
  });
}

/** Workspace packages from root `package.json` `workspaces` (no npm expand). */
function listWorkspacePackages(root: string): Io<WorkspacePackage[]> {
  return Effect.gen(function* () {
    const text = yield* textIfPresent(path.join(root, "package.json"));
    const parsed = text === null ? undefined : jsonOf<{ workspaces?: string[] | { packages?: string[] } } | null>(text);
    if (!parsed) return [];
    const globs = Array.isArray(parsed.workspaces) ? parsed.workspaces : (parsed.workspaces?.packages ?? []);
    const out: WorkspacePackage[] = [];
    for (const glob of globs) {
      for (const dir of yield* expandWorkspaceGlob(root, glob)) {
        const pkg = jsonOf<{ name?: string } | null>((yield* textIfPresent(path.join(root, dir, "package.json"))) ?? "");
        // A malformed workspace package is skipped.
        if (pkg?.name) out.push({ name: pkg.name, dir: `${dir.replace(/\/$/, "")}/` });
      }
    }
    return out.sort((a, b) => a.name.localeCompare(b.name));
  });
}

function collectBareSpecs(root: string, files: readonly string[]): Io<string[]> {
  return Effect.gen(function* () {
    const specs = new Set<string>();
    for (const file of files) {
      const text = yield* textIfPresent(path.join(root, file));
      if (text === null) continue;
      for (const site of extractImportSites(text)) {
        if (!site.spec || site.spec.startsWith(".") || site.spec.startsWith("/") || isBuiltinSpecifier(site.spec)) continue;
        specs.add(site.spec);
      }
    }
    return [...specs].sort();
  });
}

const bareSpecifiersUnder = (root: string, roots: readonly string[]): Io<string[]> => Effect.flatMap(listSourcesUnderRoots(root, roots), (files) => collectBareSpecs(root, files));

function archBannedForRoots(root: string, proposedRoots: readonly string[]): Io<string[]> {
  return Effect.map(tryLoadArch(root), (spec) => {
    if (!spec) return [];
    const layers = new Set<string>();
    for (const r of proposedRoots) layers.add(layerForFile(spec, r.endsWith("/") ? `${r}index.ts` : `${r}/index.ts`));
    const out = new Set<string>();
    for (const rule of spec.rules) {
      if (rule.kind !== "import" || !rule.forbid_specifier_substring) continue;
      if (layers.has(rule.from_layer) || rule.from_layer === "*") out.add(rule.forbid_specifier_substring);
    }
    return [...out].sort();
  });
}

interface ProposeImportsInput {
  root: string;
  proposedRoots: readonly string[];
  forbiddenZones: readonly string[];
  policy: OrgPolicyBundle | null;
}

interface ProposeImportsResult {
  allowed_imports: string[];
  banned_imports: string[];
  extraForbidden: string[];
  rationale: string[];
}

/**
 * Allowed = bare specifiers already imported under proposed roots. Banned = policy ∪ arch
 * substring rules ∪ specifiers seen only in forbidden zones. Workspace packages named by a
 * banned specifier have their directory appended so relative traversal cannot substitute.
 */
export function proposeImports(input: ProposeImportsInput): Io<ProposeImportsResult> {
  return Effect.gen(function* () {
  const rationale: string[] = [];
  const allowed = yield* bareSpecifiersUnder(input.root, input.proposedRoots);
  if (allowed.length > 0) rationale.push(`allowed_imports from imports under ${input.proposedRoots.join(", ")}`);

  const policyBanned = (input.policy?.banned_imports ?? []).map((b) => b.specifier.trim()).filter(Boolean);
  const archBanned = yield* archBannedForRoots(input.root, input.proposedRoots);
  const forbiddenOnly = (yield* bareSpecifiersUnder(input.root, input.forbiddenZones)).filter(
    (s) => !allowed.some((a) => importMatchesBan(s, a) || importMatchesBan(a, s)),
  );
  const banned = [...new Set([...policyBanned, ...archBanned, ...forbiddenOnly])].sort();
  if (policyBanned.length > 0) rationale.push(`banned_imports from org policy: ${policyBanned.join(", ")}`);
  if (archBanned.length > 0) rationale.push(`banned_imports from TARGET_ARCHITECTURE: ${archBanned.join(", ")}`);
  if (forbiddenOnly.length > 0) rationale.push(`banned_imports observed only in forbidden zones: ${forbiddenOnly.join(", ")}`);

  const extraForbidden: string[] = [];
  for (const pkg of yield* listWorkspacePackages(input.root)) {
    if (!banned.some((b) => importMatchesBan(pkg.name, b) || importMatchesBan(b, pkg.name))) continue;
    extraForbidden.push(pkg.dir);
  }
  extraForbidden.sort();
  if (extraForbidden.length > 0) {
    rationale.push(`forbidden_zones += workspace packages of banned specifiers: ${extraForbidden.join(", ")}`);
  }

  return { allowed_imports: allowed, banned_imports: banned, extraForbidden, rationale };
  });
}
