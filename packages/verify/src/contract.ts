// MSN-0450 (#400 S3.2c): the contract parsers and loader on Effect. Every validator is an Effect that fails with
// GXT_VERIFY_CONTRACT_INVALID (ContractRefusal, exit 2) and today's message; the loader reads through FsService and
// GitService, and a tracked contract missing at the base refuses GXT_VERIFY_CONTRACT_NOT_AT_BASE (exit 2).
import { isObj, sha256Hex } from "#core/canonical-json.js";
import path from "node:path";
import { Effect } from "effect";
import { parseDocument } from "yaml";
import { isDependencyPolicyRefusal, mergeDependencyPolicy, parseDependencyPolicy, type DependencyPolicy } from "#core/dependency-policy.js";
import { GXT_ERROR } from "#core/error-codes.js";
import { EXIT_CODE } from "#core/exit-codes.js";
import { type RefusalOf, refusal } from "#core/refusal.js";
import { type FsError, FsService, GitService } from "#git/services.js";
import { mergeCriticality, parseCriticality, type CriticalityRule } from "./criticality.js";
import { type DiffRefusal, gitListing } from "./diff.js";
import type { VerifyTestsRule } from "./test-integrity.js";

/**
 * The standalone verify contract (ADR-0051): what a change must satisfy, without `.gitagent/`. Humans write
 * `verify.yaml` (`opengantry.verify.v1`, ADR-0047); machines write the JSON gate contract (`opengantry.gate.v1`,
 * `gate.json`), which is read natively and mapped field for field.
 */
export const VERIFY_CONTRACT_SCHEMA = "opengantry.verify.v1" as const;
export const GATE_SCHEMA = "opengantry.gate.v1" as const;

export type VerifyCheckExpect = "exit0" | "empty";

export interface VerifyRule {
  name: string;
  /** Globs of the files the rule reads. */
  files: string[];
  /** Regex source: no added line may match it. */
  forbid: string;
  /** Why the rule exists (gate.json: `approach`). */
  why: string | null;
}

export interface VerifyCheck {
  name: string;
  run: string;
  expect: VerifyCheckExpect;
  heavy: boolean;
  /** The shorter command `--worktree` runs for a heavy check (gate.json: `self_check`); null skips it. */
  quickRun: string | null;
  /** Regex source whose matches (group 1, else the match) name failing tests, for the baseline. */
  failures: string | null;
}

/** `imports`: these files may not import those modules (a module prefix per entry). */
export interface VerifyImportRule {
  name: string;
  files: string[];
  forbid: string[];
  why: string | null;
}

/** `layers`: files under `paths` form a layer; an import into a layer named in `mayNotImport` fails. */
export interface VerifyLayer {
  name: string;
  paths: string[];
  mayNotImport: string[];
}

export interface VerifyContract {
  format: "verify_yaml" | "gate";
  base: string | null;
  allowedPaths: string[] | null;
  /** `scope.allow_new`: folders where only files that are new may change (MSN-0540); null when the contract has none. */
  allowNew: string[] | null;
  forbiddenPaths: string[];
  maxAddedLines: number | null;
  sizeExclude: string[];
  rules: VerifyRule[];
  checks: VerifyCheck[];
  imports: VerifyImportRule[];
  layers: VerifyLayer[];
  /** TS/JS specifier prefix -> repository path prefix, applied before resolution. */
  pathAliases: Record<string, string>;
  /** Roots for absolute Python imports; default the repository root. */
  pythonPaths: string[];
  /** `tests`: test integrity over these test files (ADR-0058); null when the contract has none. */
  tests: VerifyTestsRule | null;
  /** `criticality` (ADR-0051 decision 13): path classes and an optional classifier; null when the contract has none. */
  criticality: CriticalityRule | null;
  /**
   * `dependencies` (ADR-0062, `opengantry.dependency-policy.v1`): verify.yaml only, inherited tighten-only by a task
   * contract (never supplied by one); null when the contract has none. Judged by verify (dependencies.ts, issue #355 slice 3).
   */
  dependencies: DependencyPolicy | null;
  /** Keys read but not applied (gate.json `cage_protect`, `part`); reported once on stderr. */
  ignored: string[];
}

export interface LoadedVerifyContract {
  contract: VerifyContract;
  /** Repo-relative when inside the repository, else absolute. */
  path: string;
  sha256: string;
  /** `base`: read from the base commit through git; `disk`: read from the file (outside the repo or untracked). */
  source: "base" | "disk";
}

/** What parsing a contract fails with. */
export type ContractRefusal = RefusalOf<typeof GXT_ERROR.VERIFY_CONTRACT_INVALID>;
/** What loading a contract fails with: an invalid contract, one missing at the base, a failed git read, a file error. */
type ContractLoadRefusal = ContractRefusal | RefusalOf<typeof GXT_ERROR.VERIFY_CONTRACT_NOT_AT_BASE> | DiffRefusal | FsError;
/** A contract parse step. */
type Parse<A> = Effect.Effect<A, ContractRefusal>;

export function contractError(message: string, hint?: string): ContractRefusal {
  return refusal(GXT_ERROR.VERIFY_CONTRACT_INVALID, `verify contract: ${message}`, { ...(hint === undefined ? {} : { hint }), exitCode: EXIT_CODE.USAGE });
}

const invalid = (message: string): Parse<never> => Effect.fail(contractError(message));

type Obj = Record<string, unknown>;

/** A thrown parse error (YAML, JSON, RegExp) as the refusal; anything else stays the defect it was. */
function attempt<A>(f: () => A, message: (err: unknown) => string): Parse<A> {
  return Effect.suspend(() => {
    try {
      return Effect.succeed(f());
    } catch (err) {
      return invalid(message(err));
    }
  });
}

const errText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

function only(obj: Obj, keys: readonly string[], where: string): Parse<void> {
  const extra = Object.keys(obj).find((k) => !keys.includes(k));
  return extra === undefined ? Effect.void : invalid(`${where}: unknown key "${extra}"`);
}

function optStr(v: unknown, where: string): Parse<string | null> {
  if (v === undefined || v === null) return Effect.succeed(null);
  return typeof v !== "string" || !v.trim() ? invalid(`${where} must be a non-empty string`) : Effect.succeed(v);
}

function str(v: unknown, where: string): Parse<string> {
  return v === undefined || v === null ? invalid(`${where} is required`) : Effect.map(optStr(v, where), (x) => x!);
}

function strList(v: unknown, where: string): Parse<string[] | null> {
  if (v === undefined || v === null) return Effect.succeed(null);
  if (!Array.isArray(v) || v.some((x) => typeof x !== "string" || !x.trim())) return invalid(`${where} must be a list of non-empty strings`);
  return Effect.succeed(v as string[]);
}

/** A list of at least one non-empty string, or `message`. */
function someStrings(v: unknown, where: string, message: string): Parse<string[]> {
  return Effect.flatMap(strList(v, where), (xs) => (!xs || xs.length === 0 ? invalid(message) : Effect.succeed(xs)));
}

function checkRegex(source: string, where: string): Parse<string> {
  return attempt(() => (new RegExp(source, "m"), source), (err) => `${where} is not a valid regular expression: ${errText(err)}`);
}

const regex = (v: unknown, where: string): Parse<string> => Effect.flatMap(str(v, where), (s) => checkRegex(s, where));
const optRegex = (v: unknown, where: string): Parse<string | null> => Effect.flatMap(optStr(v, where), (s) => (s === null ? Effect.succeed(null) : checkRegex(s, where)));

function budget(v: unknown, where: string): Parse<number | null> {
  if (v === undefined || v === null) return Effect.succeed(null);
  return typeof v !== "number" || !Number.isInteger(v) || v < 0 ? invalid(`${where} must be a non-negative integer`) : Effect.succeed(v);
}

function bool(v: unknown, where: string): Parse<boolean> {
  if (v === undefined || v === null) return Effect.succeed(false);
  return typeof v !== "boolean" ? invalid(`${where} must be true or false`) : Effect.succeed(v);
}

function expectOf(v: unknown, where: string): Parse<VerifyCheckExpect> {
  return v !== "exit0" && v !== "empty" ? invalid(`${where} must be exit0 or empty`) : Effect.succeed(v);
}

function list(v: unknown, where: string): Parse<unknown[]> {
  if (v === undefined || v === null) return Effect.succeed([]);
  return !Array.isArray(v) ? invalid(`${where} must be a list`) : Effect.succeed(v);
}

function mapping(raw: unknown, where: string, keys: readonly string[], kind = "mapping"): Parse<Obj> {
  if (!isObj(raw)) return invalid(`${where} must be a ${kind}`);
  return Effect.as(only(raw, keys, where), raw);
}

function uniqueNames<T extends { name: string }>(items: T[], where: string): Parse<T[]> {
  const seen = new Set<string>();
  for (const i of items) {
    if (seen.has(i.name)) return invalid(`${where}: duplicate name "${i.name}"`);
    seen.add(i.name);
  }
  return Effect.succeed(items);
}

/** Each item of a list, parsed in order, with unique names. */
function named<T extends { name: string }>(raw: unknown, where: string, item: (x: unknown, i: number) => Parse<T>): Parse<T[]> {
  return Effect.flatMap(Effect.flatMap(list(raw, where), (xs) => Effect.forEach(xs, item)), (items) => uniqueNames(items, where));
}

function parseYamlRule(raw: unknown, i: number): Parse<VerifyRule> {
  const where = `rules[${String(i)}]`;
  return Effect.gen(function* () {
    const r = yield* mapping(raw, where, ["name", "files", "forbid", "why"]);
    const files = yield* someStrings(r.files, `${where}.files`, `${where}.files must list at least one glob`);
    return { name: yield* str(r.name, `${where}.name`), files, forbid: yield* regex(r.forbid, `${where}.forbid`), why: yield* optStr(r.why, `${where}.why`) };
  });
}

function parseYamlCheck(raw: unknown, i: number): Parse<VerifyCheck> {
  const where = `checks[${String(i)}]`;
  return Effect.gen(function* () {
    const c = yield* mapping(raw, where, ["name", "run", "expect", "heavy", "quick_run", "failures"]);
    return {
      name: yield* str(c.name, `${where}.name`),
      run: yield* str(c.run, `${where}.run`),
      expect: yield* expectOf(c.expect, `${where}.expect`),
      heavy: yield* bool(c.heavy, `${where}.heavy`),
      quickRun: yield* optStr(c.quick_run, `${where}.quick_run`),
      failures: yield* optRegex(c.failures, `${where}.failures`),
    };
  });
}

function relPath(v: unknown, where: string): Parse<string> {
  return Effect.flatMap(str(v, where), (s) => {
    const clean = s.replace(/\\/g, "/").replace(/^\.\//, "");
    if (clean.startsWith("/") || clean.split("/").includes("..")) return invalid(`${where} must be a repository-relative path without ".."`);
    return Effect.succeed(clean === "" ? "." : clean);
  });
}

function parseImportRule(raw: unknown, i: number): Parse<VerifyImportRule> {
  const where = `imports[${String(i)}]`;
  return Effect.gen(function* () {
    const r = yield* mapping(raw, where, ["name", "files", "forbid", "why"]);
    const files = yield* strList(r.files, `${where}.files`);
    const forbid = yield* strList(r.forbid, `${where}.forbid`);
    if (!files || files.length === 0) return yield* invalid(`${where}.files must list at least one glob`);
    if (!forbid || forbid.length === 0) return yield* invalid(`${where}.forbid must list at least one module`);
    return { name: yield* str(r.name, `${where}.name`), files, forbid, why: yield* optStr(r.why, `${where}.why`) };
  });
}

function parseLayer(raw: unknown, i: number): Parse<VerifyLayer> {
  const where = `layers[${String(i)}]`;
  return Effect.gen(function* () {
    const l = yield* mapping(raw, where, ["name", "paths", "may_not_import"]);
    const paths = yield* someStrings(l.paths, `${where}.paths`, `${where}.paths must list at least one path`);
    return { name: yield* str(l.name, `${where}.name`), paths, mayNotImport: (yield* strList(l.may_not_import, `${where}.may_not_import`)) ?? [] };
  });
}

function parseLayers(raw: unknown): Parse<VerifyLayer[]> {
  return Effect.gen(function* () {
    const layers = yield* named(raw, "layers", parseLayer);
    const known = new Set(layers.map((l) => l.name));
    for (const l of layers) {
      const target = l.mayNotImport.find((t) => !known.has(t));
      if (target !== undefined) return yield* invalid(`layers: ${l.name} may_not_import names unknown layer "${target}"`);
    }
    return layers;
  });
}

function parseTests(raw: unknown): Parse<VerifyTestsRule | null> {
  if (raw === undefined || raw === null) return Effect.succeed(null);
  return Effect.gen(function* () {
    const tests = yield* section(raw, "tests", ["files", "allow_reduction"]);
    const files = yield* someStrings(tests.files, "tests.files", "tests.files must list at least one glob");
    return { files, allowReduction: (yield* strList(tests.allow_reduction, "tests.allow_reduction")) ?? [] };
  });
}

function parseAliases(raw: unknown): Parse<Record<string, string>> {
  if (raw === undefined || raw === null) return Effect.succeed({});
  if (!isObj(raw)) return invalid("path_aliases must be a mapping of specifier prefix to repository path");
  return Effect.gen(function* () {
    const out: Record<string, string> = {};
    for (const [prefix, target] of Object.entries(raw)) {
      if (!prefix.trim() || prefix.startsWith(".")) return yield* invalid(`path_aliases: "${prefix}" must be a non-relative specifier prefix`);
      out[prefix] = yield* relPath(target, `path_aliases["${prefix}"]`);
    }
    return out;
  });
}

/** The dependency policy's own error as the contract refusal; anything else stays the defect it was. */
function dependencyPolicy<T>(fn: () => T): Parse<T> {
  return Effect.suspend(() => {
    try {
      return Effect.succeed(fn());
    } catch (err) {
      if (isDependencyPolicyRefusal(err)) return invalid(err.message.startsWith("dependencies") ? err.message : `dependencies.${err.message}`);
      return Effect.die(err);
    }
  });
}

function parseDependencies(raw: unknown): Parse<DependencyPolicy | null> {
  return raw === undefined || raw === null ? Effect.succeed(null) : dependencyPolicy(() => parseDependencyPolicy(raw));
}

function section(raw: unknown, where: string, keys: readonly string[]): Parse<Obj> {
  return raw === undefined || raw === null ? Effect.succeed({}) : mapping(raw, where, keys);
}

/** Folders by name: a pattern would quietly match nothing, and a key without a value must not read as "no limit". */
const parseFolders = (raw: unknown, where: string): Parse<string[] | null> =>
  raw === null ? invalid(`${where} is empty: list folders, or [] for none`) : Effect.flatMap(strList(raw, where), (dirs) => (dirs === null ? Effect.succeed(null) : Effect.forEach(dirs, (d, i) =>
    /[*?]/.test(d) ? invalid(`${where}[${String(i)}]: ${d} is a pattern; name the folder`) : Effect.map(relPath(d, `${where}[${String(i)}]`), (p) => p.split("/").filter((part) => part !== "" && part !== ".").join("/") || "."))));

const YAML_KEYS = ["schema", "base", "scope", "size", "rules", "checks", "imports", "layers", "path_aliases", "python_paths", "tests", "criticality", "dependencies"];

/** `verify.yaml` (`opengantry.verify.v1`). */
export function parseVerifyYaml(text: string): Effect.Effect<VerifyContract, ContractRefusal> {
  return Effect.gen(function* () {
    const doc = parseDocument(text, { uniqueKeys: true });
    if (doc.errors.length > 0) return yield* invalid(`invalid YAML: ${doc.errors[0]!.message.split("\n")[0]!}`);
    const data: unknown = yield* attempt(() => doc.toJS({ maxAliasCount: 0 }) as unknown, (err) => `invalid YAML: ${errText(err)}`);
    if (!isObj(data)) return yield* invalid("expected a mapping");
    yield* only(data, YAML_KEYS, "top level");
    if (data.schema !== VERIFY_CONTRACT_SCHEMA) return yield* invalid(`schema must be ${VERIFY_CONTRACT_SCHEMA}`);
    const scope = yield* section(data.scope, "scope", ["allowed_paths", "allow_new", "forbidden_paths"]);
    const size = yield* section(data.size, "size", ["max_added_lines", "exclude"]);
    return {
      format: "verify_yaml",
      base: yield* optStr(data.base, "base"),
      allowedPaths: yield* strList(scope.allowed_paths, "scope.allowed_paths"),
      allowNew: yield* parseFolders(scope.allow_new, "scope.allow_new"),
      forbiddenPaths: (yield* strList(scope.forbidden_paths, "scope.forbidden_paths")) ?? [],
      maxAddedLines: yield* budget(size.max_added_lines, "size.max_added_lines"),
      sizeExclude: (yield* strList(size.exclude, "size.exclude")) ?? [],
      rules: yield* named(data.rules, "rules", parseYamlRule),
      checks: yield* named(data.checks, "checks", parseYamlCheck),
      imports: yield* named(data.imports, "imports", parseImportRule),
      layers: yield* parseLayers(data.layers),
      pathAliases: yield* parseAliases(data.path_aliases),
      pythonPaths: yield* Effect.flatMap(strList(data.python_paths, "python_paths"), (ps) => Effect.forEach(ps ?? ["."], (p, i) => relPath(p, `python_paths[${String(i)}]`))),
      tests: yield* parseTests(data.tests),
      criticality: yield* parseCriticality(data.criticality),
      dependencies: yield* parseDependencies(data.dependencies),
      ignored: [],
    } satisfies VerifyContract;
  });
}

/**
 * Repository law for a contract that is not the repository's own `verify.yaml` (a task's gate.json, a handover
 * contract): the base `verify.yaml`'s imports, layers, aliases, Python roots, rules, forbidden paths and `dependencies` join the
 * task's, tighten-only. Checks, size and allowed paths stay the task's (ADR-0051, MSN-0279).
 */
export function mergeRepositoryLaw(task: VerifyContract, repo: VerifyContract): Effect.Effect<VerifyContract, ContractRefusal> {
  // Only the repository section supplies dependency authority (ADR-0062 owner decision 2); a task may only tighten it.
  if (task.dependencies && !repo.dependencies) return invalid("dependencies: a task contract cannot supply a dependencies policy; the repository verify.yaml has none to tighten");
  const layers = new Map<string, VerifyLayer>();
  for (const l of [...repo.layers, ...task.layers]) {
    const seen = layers.get(l.name);
    layers.set(l.name, seen
      ? { name: l.name, paths: [...new Set([...seen.paths, ...l.paths])], mayNotImport: [...new Set([...seen.mayNotImport, ...l.mayNotImport])] }
      : l);
  }
  return Effect.map(dependencyPolicy(() => mergeDependencyPolicy(repo.dependencies, task.dependencies)), (dependencies) => ({
    ...task,
    forbiddenPaths: [...new Set([...repo.forbiddenPaths, ...task.forbiddenPaths])],
    rules: [...repo.rules, ...task.rules],
    imports: [...repo.imports, ...task.imports],
    layers: [...layers.values()],
    pathAliases: { ...task.pathAliases, ...repo.pathAliases },
    pythonPaths: [...new Set([...repo.pythonPaths, ...task.pythonPaths])],
    tests: mergeTests(repo.tests, task.tests),
    criticality: mergeCriticality(repo.criticality, task.criticality),
    dependencies,
  }));
}

/**
 * The repository's test files stay covered; a task contract adds files, and its `allow_reduction` (the task approver's
 * explicit decision, reported in the result) joins the repository's.
 */
function mergeTests(repo: VerifyTestsRule | null, task: VerifyTestsRule | null): VerifyTestsRule | null {
  if (!repo || !task) return repo ?? task;
  return { files: [...new Set([...repo.files, ...task.files])], allowReduction: [...new Set([...repo.allowReduction, ...task.allowReduction])] };
}

const GATE_KEYS = ["schema", "base", "allowed_paths", "forbidden_paths", "max_added_lines", "size_exclude", "rules", "checks", "cage_protect", "criticality"];

function parseGateRule(raw: unknown, i: number): Parse<VerifyRule> {
  const where = `rules[${String(i)}]`;
  return Effect.gen(function* () {
    const r = yield* mapping(raw, where, ["name", "approach", "files", "forbid"], "object");
    const files = yield* someStrings(r.files, `${where}.files`, `${where}.files must list at least one glob`);
    return { name: yield* str(r.name, `${where}.name`), files, forbid: yield* regex(r.forbid, `${where}.forbid`), why: yield* optStr(r.approach, `${where}.approach`) };
  });
}

function parseGateCheck(raw: unknown, i: number, ignored: Set<string>): Parse<VerifyCheck> {
  const where = `checks[${String(i)}]`;
  return Effect.gen(function* () {
    const c = yield* mapping(raw, where, ["name", "cmd", "expect", "heavy", "self_check", "failures", "part"], "object");
    if (c.part !== undefined) ignored.add("checks[].part");
    return {
      name: yield* str(c.name, `${where}.name`),
      run: yield* str(c.cmd, `${where}.cmd`),
      expect: yield* expectOf(c.expect, `${where}.expect`),
      heavy: yield* bool(c.heavy, `${where}.heavy`),
      quickRun: yield* optStr(c.self_check, `${where}.self_check`),
      failures: yield* optRegex(c.failures, `${where}.failures`),
    };
  });
}

/** `gate.json` (`opengantry.gate.v1`, or its old name). */ function parseGate(text: string): Parse<VerifyContract> {
  return Effect.gen(function* () {
    const data: unknown = yield* attempt(() => JSON.parse(text) as unknown, (err) => `invalid JSON: ${errText(err)}`);
    if (!isObj(data)) return yield* invalid("expected a JSON object");
    yield* only(data, GATE_KEYS, "top level");
    if (data.schema !== GATE_SCHEMA && data.schema !== "commitly.gate.v1") // the older name (MSN-0374)
      return yield* invalid(`schema must be ${GATE_SCHEMA}`);
    const ignored = new Set<string>();
    if (data.cage_protect !== undefined) ignored.add("cage_protect");
    const checks = yield* Effect.flatMap(list(data.checks, "checks"), (xs) => Effect.forEach(xs, (c, i) => parseGateCheck(c, i, ignored)));
    return {
      format: "gate",
      base: yield* optStr(data.base, "base"),
      allowedPaths: yield* strList(data.allowed_paths, "allowed_paths"),
      allowNew: null,
      forbiddenPaths: (yield* strList(data.forbidden_paths, "forbidden_paths")) ?? [],
      maxAddedLines: yield* budget(data.max_added_lines, "max_added_lines"),
      sizeExclude: (yield* strList(data.size_exclude, "size_exclude")) ?? [],
      rules: yield* named(data.rules, "rules", parseGateRule),
      checks: yield* uniqueNames(checks, "checks"),
      imports: [],
      layers: [],
      pathAliases: {},
      pythonPaths: ["."],
      tests: null,
      criticality: yield* parseCriticality(data.criticality),
      dependencies: null,
      ignored: [...ignored].sort(),
    } satisfies VerifyContract;
  });
}

/** By extension: `.json` is a JSON gate contract, anything else `verify.yaml`. */
export function parseVerifyContract(text: string, file: string): Effect.Effect<VerifyContract, ContractRefusal> {
  return file.toLowerCase().endsWith(".json") ? parseGate(text) : parseVerifyYaml(text);
}

function readDisk(abs: string): Effect.Effect<string, ContractRefusal, FsService> {
  return Effect.flatMap(Effect.service(FsService), (fs) => fs.readText(abs)).pipe(
    // eslint-disable-next-line no-restricted-syntax -- refusal-ok: an unreadable contract is the GXT_VERIFY_CONTRACT_INVALID refusal 4.x threw, with the errno code
    Effect.mapError((err) =>
      contractError(`cannot read ${abs} (${/^(E[A-Z]+)\b/.exec(err.message)?.[1] ?? "ERROR"})`, "Pass --contract <file>, or add verify.yaml at the repository root."),
    ),
  );
}

/** Whether git tracks a repository path now: in the index or in HEAD, for the change writes both. A failed listing refuses (MSN-0389). */
const tracks = (root: string, rel: string): Effect.Effect<boolean, DiffRefusal, GitService> =>
  Effect.flatMap(gitListing(root, ["--literal-pathspecs", "ls-files", "-z", "--", rel]), (listed) => (listed.includes(rel) ? Effect.succeed(true) : Effect.map(gitListing(root, ["--literal-pathspecs", "ls-tree", "-r", "-z", "--full-tree", "--name-only", "HEAD", "--", rel]), (there) => there.includes(rel))));

/** A file as committed at `rev`, null when that commit does not have it; a failed read refuses, it never means "absent". */
const blobAt = (root: string, rev: string, rel: string): Effect.Effect<string | null, DiffRefusal, GitService> =>
  Effect.flatMap(Effect.service(GitService), (g) => g.blobAt(root, rev, rel)).pipe(
    // eslint-disable-next-line no-restricted-syntax -- refusal-ok: a failed read becomes the refusal, with git's first line
    Effect.mapError((e) => refusal(GXT_ERROR.VERIFY_GIT_FAILED, `verify: cannot read ${rel} at ${rev.slice(0, 12)}: ${(e.message.trim() || "git ls-tree failed").split("\n")[0] ?? ""}`, { exitCode: EXIT_CODE.USAGE })),
  );

/** The first link inside `root` that leads to the folder `dir`, also by way of links outside; null when there is none. */
function linkInside(root: string, dir: string): Effect.Effect<string | null, FsError, FsService> {
  return Effect.gen(function* () {
    const fs = yield* FsService;
    const rest = dir.split(path.sep);
    let at = path.parse(dir).root; // free of links at every step
    while (rest.length > 0) {
      const next = path.join(at, rest.shift()!); // "" and "." stay, ".." goes up
      if ((yield* fs.stat(next)) !== "symlink") at = next;
      else if (`${at}/`.startsWith(`${root}/`)) return next;
      else {
        const target = yield* fs.readLink(next);
        if (path.isAbsolute(target)) at = path.parse(target).root;
        rest.unshift(...target.split(path.sep));
      }
    }
    return null;
  });
}

/**
 * A contract that the base commit has is read from there, and its `base:` is never used: the change under review supplies
 * neither its own contract nor the commit that contract comes from (ADR-0051). The base decides that, not the index, HEAD
 * or `.gitignore`, which the change can write (MSN-0541). Only a contract outside the repository, or one git does not know,
 * is read from disk and may name its base. `resolveBase` receives the contract's own base (null when it does not count)
 * and whether git knows the contract.
 */
export function loadVerifyContract<E, R>(
  root: string,
  file: string,
  resolveBase: (contractBase: string | null, tracked: boolean) => Effect.Effect<string, E, R>,
  baseGiven = false,
): Effect.Effect<{ loaded: LoadedVerifyContract; base: string }, ContractLoadRefusal | E, R | FsService | GitService> {
  return Effect.gen(function* () {
    const given = path.resolve(root, file);
    const diskText = yield* readDisk(given);
    // `root` is a real path; resolve the contract's directory the same way, so a path through a symlinked directory
    // (macOS /tmp, a CI mount) is still recognised as inside the repository. The file name itself is kept: following
    // a symlinked contract file would let a branch point verify.yaml at an untracked file.
    const fs = yield* FsService;
    const abs = path.join(yield* fs.realPath(path.dirname(given)), path.basename(given));
    // A link inside the repository belongs to the change under review, which could point the path at a looser contract.
    const link = yield* linkInside(root, path.dirname(given));
    if (link !== null) return yield* Effect.fail(contractError(`${file} lies behind the link ${path.relative(root, link)}, which a change can turn to another contract`, "Name the real path of the contract."));
    const disk = yield* parseVerifyContract(diskText, abs);
    const rel = path.relative(root, abs).split(path.sep).join("/");
    const fromDisk = { contract: disk, path: abs, sha256: sha256Hex(diskText), source: "disk" as const };
    if (rel.startsWith("../") || path.isAbsolute(rel)) return { loaded: fromDisk, base: yield* resolveBase(disk.base, false) };
    const tracked = yield* tracks(root, rel);
    // One that names its base must never have been committed on this branch, or it could name a commit without it.
    const known = tracked || (!baseGiven && (yield* gitListing(root, ["log", "-1", "-z", "--format=%H", "--full-history", "HEAD", "--", `:(top,literal)${rel}`, `:(top,exclude,literal)${rel}/`])).length > 0);
    const base = yield* resolveBase(known ? null : disk.base, known);
    const at = yield* blobAt(root, base, rel);
    if (at === null && !tracked) return { loaded: fromDisk, base };
    if (at === null) {
      return yield* Effect.fail(
        refusal(GXT_ERROR.VERIFY_CONTRACT_NOT_AT_BASE, `verify contract: ${rel} is tracked but not in the base commit ${base.slice(0, 12)}; a change cannot supply its own contract`, {
          hint: "Merge the contract into the base branch first, or pass a contract from outside the repository.",
          exitCode: EXIT_CODE.USAGE,
        }),
      );
    }
    return { loaded: { contract: yield* parseVerifyContract(at, rel), path: rel, sha256: sha256Hex(at), source: "base" as const }, base };
  });
}
