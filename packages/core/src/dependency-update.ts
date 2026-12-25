import { canonicalJson, isObj } from "./canonical-json.js";

/**
 * The `dependency_update` structural kind of trusted automation (ADR-0057): what a dependency bot may change without
 * a mission. A `package.json` may only change the version strings of dependencies it already declares; an npm lockfile
 * may change freely, but every install entry that is new or changed must resolve to an allowed registry with an
 * integrity hash and the entry's own package, and a local folder's entry may change but not appear.
 * So a bot can bump, and nothing can add a package, a script, a git or tarball dependency, or another registry.
 */

type Json = unknown;

const DEPENDENCY_SECTIONS = new Set(["dependencies", "devDependencies", "optionalDependencies", "peerDependencies", "overrides"]);
const LOCKFILE_TOP = new Set(["packages", "dependencies"]);

type DependencyFileKind = "manifest" | "lockfile";

/** `package.json` is a manifest, `package-lock.json` and `npm-shrinkwrap.json` are lockfiles; anything else is null. */
export function dependencyFileKind(path: string): DependencyFileKind | null {
  const base = path.slice(path.lastIndexOf("/") + 1);
  if (base === "package.json") return "manifest";
  if (base === "package-lock.json" || base === "npm-shrinkwrap.json") return "lockfile";
  return null;
}

/** A version range or tag, or an `npm:` alias of one; a URL, git, file (`..`, `x.tgz`) or owner/repo spec is none. */
const REGISTRY_SPEC = /^(?!\s*\.|.*\.(?:[tT][gG][zZ]|[tT][aA][rR]|[tT][aA][rR]\.[gG][zZ])\s*$)(?:npm:(?:@[\w.-]+\/)?[\w.-]+(?:@[\w.+*^~<>=| -]*)?|[\w.+*^~<>=| -]*)$/;
const aliasOf = (spec: unknown): string => (typeof spec === "string" ? (/^npm:((?:@[^@/]+\/)?[^@]+)/.exec(spec)?.[1] ?? "") : "");
/** The package an entry installs: its `name`, in the legacy tree its `npm:` version, else its own key. */
const packageOf = (entry: Record<string, Json>, key: string): string => (typeof entry.name === "string" ? entry.name : aliasOf(entry.version) || key);

function same(a: Json, b: Json): boolean {
  return canonicalJson(a) === canonicalJson(b);
}

function sameKeys(a: Record<string, Json>, b: Record<string, Json>): boolean {
  return same(Object.keys(a).sort(), Object.keys(b).sort());
}

/** A dependency section (or a nested `overrides` object): the same names, string values may differ. */
function sectionProblem(where: string, before: Json, after: Json): string | null {
  if (!isObj(before) || !isObj(after)) return same(before, after) ? null : `${where} changed shape`;
  if (!sameKeys(before, after)) return `${where}: a dependency was added or removed`;
  for (const name of Object.keys(after)) {
    const b = before[name];
    const a = after[name];
    if (typeof b === "string" && typeof a === "string") {
      if (a === b || (REGISTRY_SPEC.test(a) && aliasOf(a) === aliasOf(b))) continue;
      return `${where}.${name}: ${a} names a source or another package, not a version`;
    }
    const nested = sectionProblem(`${where}.${name}`, b, a);
    if (nested) return nested;
  }
  return null;
}

/** Why a `package.json` change is more than a version bump, or null when it is only that. */
export function manifestUpdateProblem(before: Json, after: Json): string | null {
  if (!isObj(before) || !isObj(after)) return "not a JSON object";
  if (!sameKeys(before, after)) return "a top-level field was added or removed";
  for (const key of Object.keys(after)) {
    if (DEPENDENCY_SECTIONS.has(key)) {
      const problem = sectionProblem(key, before[key], after[key]);
      if (problem) return problem;
    } else if (!same(before[key], after[key])) {
      return `${key} changed`;
    }
  }
  return null;
}

/** npm downloads what an entry's own dependencies name when the locked package does not fit: no new source there either. */
function edgeProblem(where: string, before: Json, entry: Record<string, Json>): string | null {
  for (const section of DEPENDENCY_SECTIONS) {
    const [was, now] = [isObj(before) ? before[section] : undefined, entry[section]];
    for (const [name, spec] of Object.entries(isObj(now) ? now : {})) {
      if (typeof spec === "string" && !REGISTRY_SPEC.test(spec) && (!isObj(was) || was[name] !== spec)) return `${where}: ${section}.${name} names a source, not a version (${spec})`;
    }
  }
  return null;
}

/** The address as the registry reads it: `%2f` and `%40` decoded, `..` resolved; "" when it is none. */
function addressOf(url: string): string {
  if (!URL.canParse(url)) return "";
  const at = new URL(url);
  at.pathname = at.pathname.replaceAll(/%2f/gi, "/").replaceAll("%40", "@");
  return at.href;
}

function entryProblem(where: string, name: string, before: Json, entry: Json, registries: readonly string[]): string | null {
  if (!isObj(entry)) return `${where}: not an object`;
  if (isObj(before) && packageOf(before, name) !== packageOf(entry, name)) return `${where}: is another package now`;
  if (entry.link === true) return `${where}: a new or changed link to a local package`;
  if (entry.inBundle === true && entry.resolved === undefined) return edgeProblem(where, before, entry); // npm installs the tarball an entry names, bundled or not
  const resolved = entry.resolved;
  if (typeof resolved !== "string") return `${where}: no resolved URL`;
  const url = addressOf(resolved);
  // What follows a registry's own address. A query, a fragment or another escape there can only hide which package it names.
  const rests = registries.map(addressOf).flatMap((r) => (r !== "" && url.startsWith(r) ? [url.slice(r.length)] : [])).filter((rest) => !/[?#%]/.test(rest));
  if (rests.length === 0) return `${where}: resolves outside the allowed registries (${resolved})`;
  // npm's own layout is <registry>/<package>/-/<file>; a registry with another one names no package to compare.
  if (rests.every((rest) => rest.includes("/-/") && /(?:^|\/)((?:@[^/]+\/)?[^/]+)$/.exec(rest.slice(0, rest.lastIndexOf("/-/")))?.[1] !== packageOf(entry, name))) return `${where}: resolves to another package (${resolved})`;
  if (typeof entry.integrity !== "string" || entry.integrity.length === 0) return `${where}: no integrity hash`;
  return edgeProblem(where, before, entry);
}

/** A `packages` key that is a folder on disk (a `file:` dependency or workspace source), not an install location. */
function isLocalPackage(key: string): boolean {
  return !key.startsWith("node_modules/") && !key.includes("/node_modules/");
}

/**
 * A local folder's entry describes source already in the repository, and changes when that source's package.json does;
 * what it pulls in appears as `node_modules/…` entries, which are judged against the registries. A new local package
 * or one that suddenly resolves somewhere is not a bump.
 */
function localPackageProblem(key: string, before: Json, after: Json): string | null {
  if (before === undefined) return `${key}: a new local package`;
  if (!isObj(after)) return `${key}: not an object`;
  if (after.link === true || typeof after.resolved === "string") return `${key}: a local package that now links or resolves elsewhere`;
  return edgeProblem(key, before, after);
}

/** lockfileVersion 2's legacy `dependencies` tree: every new or changed entry, at any depth. */
function legacyProblem(where: string, before: Json, after: Json, registries: readonly string[]): string | null {
  if (!isObj(after)) return null;
  const prev = isObj(before) ? before : {};
  for (const [name, entry] of Object.entries(after)) {
    const old = prev[name];
    if (same(old, entry)) continue;
    const here = `${where} ${name}`;
    const { dependencies: nested, requires: _requires, ...own } = isObj(entry) ? entry : {};
    const { dependencies: _oldNested, requires: _oldRequires, ...oldOwn } = isObj(old) ? old : {};
    if (!same(own, oldOwn)) {
      const problem = entryProblem(here, name, old, entry, registries);
      if (problem) return problem;
    }
    const deeper = legacyProblem(here, isObj(old) ? old.dependencies : undefined, nested, registries);
    if (deeper) return deeper;
  }
  return null;
}

/** Why an npm lockfile change is more than a registry update, or null (lockfileVersion 2 and 3). */
export function lockfileUpdateProblem(before: Json, after: Json, registries: readonly string[]): string | null {
  if (!isObj(before) || !isObj(after)) return "not a JSON object";
  for (const doc of [before, after]) {
    if (doc.lockfileVersion !== 2 && doc.lockfileVersion !== 3) return `lockfileVersion ${String(doc.lockfileVersion)} is not supported (2 or 3)`;
  }
  for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
    if (!LOCKFILE_TOP.has(key) && !same(before[key], after[key])) return `${key} changed`;
  }
  const bp = isObj(before.packages) ? before.packages : {};
  const ap = isObj(after.packages) ? after.packages : {};
  const root = manifestUpdateProblem(bp[""] ?? {}, ap[""] ?? {});
  if (root) return `the root entry: ${root}`;
  for (const [key, entry] of Object.entries(ap)) {
    if (key === "" || same(bp[key], entry)) continue;
    const problem = isLocalPackage(key) ? localPackageProblem(key, bp[key], entry) : entryProblem(key, key.slice(key.lastIndexOf("node_modules/") + "node_modules/".length), bp[key], entry, registries);
    if (problem) return problem;
  }
  return legacyProblem("dependencies", before.dependencies, after.dependencies, registries);
}
