// MSN-0448 (#400 S3.2a): the contract engine on Effect over GitService, FsService, ProcService and Clock. A usage
// problem refuses with its GXT_VERIFY_* code (InputRefusal, exit 2). MSN-0449 (#400 S3.2b): imports, test integrity,
// criticality and dependencies run as Effects. MSN-0450 (#400 S3.2c): so do the contract loader and the signature check.
import crypto from "node:crypto";
import path from "node:path";
import { Effect } from "effect";
import { nowIso, nowUtcSeconds } from "#core/clock.js";
import { dependencyPolicyRevision } from "#core/dependency-policy.js";
import { GXT_ERROR, type GxtErrorCode } from "#core/error-codes.js";
import { EXIT_CODE } from "#core/exit-codes.js";
import { type Refusal, refusal } from "#core/refusal.js";
import { type FsError, FsService, GitService, type ProcService } from "#git/services.js";
import {
  parseVerifyBaseline,
  runVerifyCheck,
  type CheckRun,
  type VerifyBaselineFailures,
  type VerifyCheckResult,
  type VerifyMode,
} from "./checks.js";
import { canonicalReceiptUtf8, signReceiptMessageEffect, verifySignatureWithAllowedSignersEffect, type ReceiptSignature } from "#git/receipt-signing.js";
import {
  contractError,
  loadVerifyContract,
  mergeRepositoryLaw,
  parseVerifyYaml,
  type LoadedVerifyContract,
  type VerifyContract,
} from "./contract.js";
import { judgeDependencies, verifyDependenciesProblem, type VerifyDependencies } from "./dependencies.js";
import { addedLinesOf, changedFiles, countAddedLines, gitListing } from "./diff.js";
import { newTo, patternCoversPath } from "#core/path-glob.js";
import { judgePath, pathLaw } from "#core/path-law.js";
import { diskSourceTree, evaluateImports, gitSourceTree, type ImportFindings, type SourceTree } from "./imports.js";
import type { KeylessSignature, SigstoreApi } from "./keyless.js";
import { judgeCriticality, type CriticalityVerdict } from "./criticality.js";
import { evaluateTestIntegrity, type TestFileCounts, type TestMetric } from "./test-integrity.js";

/**
 * What the contract engine fails with: a refusal family, or a file error it could not read or write past.
 */
export type VerifyRefusal = Refusal | FsError;
/** The services verify runs over. */
export type VerifyEnv = GitService | FsService | ProcService | SigstoreApi;
type Verify<A> = Effect.Effect<A, VerifyRefusal, VerifyEnv>;

export const VERIFY_RESULT_SCHEMA = "opengantry.verify-result.v1" as const;
/**
 * A result with a `dependencies` section (issue #355 slice 3). A reader that only knows v1 refuses it by its schema
 * check instead of ignoring the section (ADR-0062 DEP06); a result without the section stays v1.
 */
export const VERIFY_RESULT_SCHEMA_V2 = "opengantry.verify-result.v2" as const;
export const VERIFY_BASELINE_SCHEMA = "opengantry.verify-baseline.v1" as const;
export const DEFAULT_VERIFY_CONTRACT = "verify.yaml";
export const DEFAULT_VERIFY_BASELINE = "verify-baseline.json";
/** The problem of a full or quick run on a tree with uncommitted changes. */
export const UNCOMMITTED_PROBLEM = "the tree has uncommitted changes: commit first, or use --worktree to include them";

/** Digest-only verify result (ADR-0051): paths, counts and verdicts, never file contents or command output. */
export interface VerifyContractResult {
  schema: typeof VERIFY_RESULT_SCHEMA | typeof VERIFY_RESULT_SCHEMA_V2;
  status: "pass" | "fail";
  mode: VerifyMode;
  head: string;
  base: string;
  contract: {
    path: string;
    sha256: string;
    source: LoadedVerifyContract["source"];
    format: VerifyContract["format"];
    /** gate.json keys read but not applied (`cage_protect`, `checks[].part`). */
    ignored: string[];
  };
  written: string;
  paths: { changed: string[]; outside: string[]; forbidden: string[] };
  size: { added: number; max: number | null; files: number };
  rules: { name: string; why: string | null; violations: { file: string; line: number }[] }[];
  /** The repository's base `verify.yaml` merged into a task contract (gate.json, a handover contract); else null. */
  inherited: { path: string; sha256: string } | null;
  imports: ImportFindings["imports"];
  layers: ImportFindings["layers"];
  /** Files an imports or layers rule covers that verify cannot parse. */
  skipped: string[];
  /** `tests` (ADR-0058): the changed test files' counts at base and head; null when the contract has no `tests`. */
  tests: { allow_reduction: string[]; files: TestFileCounts[]; skipped: string[]; worse: TestMetric[] } | null;
  checks: VerifyCheckResult[];
  /** ADR-0051 decision 14: how much the change needs a person; inside the signed payload. Never a problem by itself. */
  criticality: CriticalityVerdict;
  /**
   * Dependency admission (ADR-0062, `opengantry.verify-dependencies.v1`): present, and the schema v2, exactly when the
   * effective contract has a `dependencies` policy. Inside the signed payload. Under `mode: enforce` a hold or fail is
   * a problem; under `audit` it is reported only.
   */
  dependencies?: VerifyDependencies;
  problems: string[];
  /** `--sign`: the receipt-signing envelope over the canonical result without this field; `--sign keyless`: a Sigstore bundle. */
  signature?: ReceiptSignature | KeylessSignature;
}

export interface VerifyContractOptions {
  cwd?: string;
  /** Default `verify.yaml` at the repository root. */
  contract?: string;
  base?: string;
  mode?: VerifyMode;
  baselineFile?: string;
  /** Called after each check, e.g. to print progress and a failing check's output on stderr. */
  onCheck?: (run: CheckRun) => void;
  /** Sign the result with the git signing key (receipt-signing.ts). */
  sign?: boolean;
  /** `--criticality-record <dir>`: write the criticality classifier's input and output there (it may hold the diff). */
  recordDir?: string;
  /** UTC timestamp (`2026-11-16T00:00:00Z`) dependency approvals are judged at; default the current time. */
  now?: string;
}

interface Prepared {
  root: string;
  loaded: LoadedVerifyContract;
  base: string;
  /** Where the change left the base: what changed is measured from this commit; the rules come from `base`. */
  fork: string;
  head: string;
  dirty: boolean;
  inherited: VerifyContractResult["inherited"];
}

type VerifyCode = GxtErrorCode & `GXT_VERIFY_${string}`;

function prep(code: VerifyCode, message: string, hint?: string): Refusal {
  return refusal(code, `verify: ${message}`, { ...(hint === undefined ? {} : { hint }), exitCode: EXIT_CODE.USAGE });
}

/** stdout of a git run, or null when it failed or broke (as gitRun's `ok`). */
function gitStdout(root: string, args: ReadonlyArray<string>): Effect.Effect<string | null, never, GitService> {
  return Effect.flatMap(Effect.service(GitService), (g) => g.run(root, args)).pipe(
    Effect.map((r) => (r.ok ? r.stdout : null)),
    // eslint-disable-next-line no-restricted-syntax -- refusal-ok: GitBroken is a service failure, not a refusal; gitRun read it as a failed run in 4.x
    Effect.catchTag("GitBroken", () => Effect.succeed(null)),
  );
}

/** The commit `ref` names, or null (as gitRevParse). */
const revParse = (root: string, ref: string): Effect.Effect<string | null, never, GitService> =>
  Effect.map(gitStdout(root, ["rev-parse", "--verify", `${ref}^{commit}`]), (out) => (out?.trim() ? out.trim() : null));

function repoRoot(cwd: string): Effect.Effect<string, Refusal | FsError, GitService | FsService> {
  return Effect.gen(function* () {
    const top = (yield* gitStdout(cwd, ["rev-parse", "--show-toplevel"]))?.trim();
    if (!top) return yield* Effect.fail(prep(GXT_ERROR.VERIFY_NOT_GIT, "not inside a git work tree", "Run it from the repository you want to verify."));
    return yield* Effect.flatMap(Effect.service(FsService), (fs) => fs.realPath(top));
  });
}

function prepare(opts: VerifyContractOptions): Verify<Prepared> {
  return Effect.gen(function* () {
    const root = yield* repoRoot(path.resolve(opts.cwd ?? process.cwd()));
    const head = yield* revParse(root, "HEAD");
    if (!head) return yield* Effect.fail(prep(GXT_ERROR.VERIFY_NO_HEAD, "the repository has no commit at HEAD"));
    // An explicit file is relative to the working directory; the default lives at the repository root.
    const file = opts.contract ? path.resolve(opts.cwd ?? process.cwd(), opts.contract) : path.join(root, DEFAULT_VERIFY_CONTRACT);
    // The loader reads a tracked contract at the commit this callback resolves.
    const { loaded, base } = yield* loadVerifyContract(root, file, (contractBase, tracked) =>
      Effect.gen(function* () {
        const ref = opts.base ?? contractBase;
        if (!ref && tracked) {
          return yield* Effect.fail(
            prep(
              GXT_ERROR.VERIFY_BASE_REQUIRED,
              "the contract is committed in this repository, so it cannot name its own base: pass --base <ref>",
              "In CI, pass the pull request's base commit, e.g. --base ${{ github.event.pull_request.base.sha }}.",
            ),
          );
        }
        if (!ref) return yield* Effect.fail(prep(GXT_ERROR.VERIFY_BASE_MISSING, "no base commit: pass --base <ref> or set base: in the contract"));
        const sha = yield* revParse(root, ref);
        if (!sha) return yield* Effect.fail(prep(GXT_ERROR.VERIFY_BASE_INVALID, `base ${ref} does not resolve to a commit`, "In CI, fetch full history (actions/checkout fetch-depth: 0)."));
        return sha;
      }),
      opts.base !== undefined,
    );
    const status = yield* Effect.flatMap(Effect.service(GitService), (g) => g.output(root, ["status", "--porcelain"], { code: GXT_ERROR.VERIFY_GIT_FAILED })).pipe(
      // eslint-disable-next-line no-restricted-syntax -- refusal-ok: a failed status read is the GXT_VERIFY_GIT_FAILED refusal gitOutput threw in 4.x
      Effect.mapError((e) =>
        refusal(GXT_ERROR.VERIFY_GIT_FAILED, e._tag === "GitFailed" ? e.message : `gantry: git status --porcelain failed: ${e.message.trim().split("\n")[0] || "exit null"}`, { exitCode: EXIT_CODE.USAGE }),
      ),
    );
    // The change is measured from the merge base, with --worktree too: what the base branch changed since is not part of it (MSN-0533).
    const merged = yield* Effect.flatMap(Effect.service(GitService), (g) => g.run(root, ["merge-base", "--all", base, head])).pipe(
      // eslint-disable-next-line no-restricted-syntax -- refusal-ok: a git that broke is refused right below, as a failed one
      Effect.catchTag("GitBroken", (e) => Effect.succeed({ ok: false, status: null, stdout: "", stderr: e.message })),
    );
    // Exit 1 is git's answer "no common commit"; any other failure is no answer (MSN-0549).
    if (!merged.ok && merged.status !== 1) return yield* Effect.fail(prep(GXT_ERROR.VERIFY_GIT_FAILED, `cannot tell where the change left the base: ${merged.stderr.trim().split("\n")[0] || "git merge-base failed"}`));
    const forks = merged.stdout.split("\n").filter(Boolean);
    if (forks.length > 1) return yield* Effect.fail(prep(GXT_ERROR.VERIFY_BASE_INVALID, `the base and HEAD have ${String(forks.length)} merge bases, so the change cannot be told apart`, "Merge the base branch into this branch first."));
    const { contract, inherited } = yield* withRepositoryLaw(root, base, loaded);
    if (contract.allowNew && forks.length === 0) return yield* Effect.fail(prep(GXT_ERROR.VERIFY_BASE_INVALID, `allow_new needs the commit where the branch left ${base.slice(0, 12)}, and git finds none`, "Fetch the full history (actions/checkout: fetch-depth: 0)."));
    return { root, loaded: { ...loaded, contract }, base, fork: forks[0] ?? base, head, dirty: status.trim() !== "", inherited };
  });
}

/** A task contract (not the repository's own verify.yaml) also answers to the base commit's verify.yaml. */
function withRepositoryLaw(root: string, base: string, loaded: LoadedVerifyContract): Effect.Effect<{ contract: VerifyContract; inherited: VerifyContractResult["inherited"] }, Refusal, GitService> {
  if (loaded.source === "base" && loaded.path === DEFAULT_VERIFY_CONTRACT) return Effect.succeed({ contract: loaded.contract, inherited: null });
  return Effect.gen(function* () {
    // Only an absent verify.yaml means no repository law (MSN-0389).
    const text = yield* Effect.flatMap(Effect.service(GitService), (g) => g.blobAt(root, base, DEFAULT_VERIFY_CONTRACT)).pipe(
      // eslint-disable-next-line no-restricted-syntax -- refusal-ok: a failed read of the base verify.yaml is the GXT_VERIFY_GIT_FAILED refusal 4.x threw
      Effect.mapError((e) =>
        prep(GXT_ERROR.VERIFY_GIT_FAILED, `cannot read ${DEFAULT_VERIFY_CONTRACT} at ${base.slice(0, 12)}: ${(e.message.trim() || "git ls-tree failed").split("\n")[0] ?? ""}`),
      ),
    );
    if (text === null) {
      // Dependency authority comes from the base verify.yaml only (ADR-0062 owner decision 2): with no floor to tighten,
      // a task contract's own section would supply it.
      if (loaded.contract.dependencies) {
        return yield* Effect.fail(contractError(`dependencies: ${loaded.path} cannot supply a dependencies policy; the base commit has no ${DEFAULT_VERIFY_CONTRACT} to inherit one from`));
      }
      return { contract: loaded.contract, inherited: null };
    }
    const repo = yield* parseVerifyYaml(text).pipe(
      // eslint-disable-next-line no-restricted-syntax -- refusal-ok: an invalid base verify.yaml stays GXT_VERIFY_CONTRACT_INVALID, with the path in front as in 4.x
      Effect.mapError((err) => contractError(`the repository ${DEFAULT_VERIFY_CONTRACT} at ${base.slice(0, 12)}: ${err.message.replace(/^verify contract: /, "")}`)),
    );
    const sha256 = crypto.createHash("sha256").update(text).digest("hex");
    return { contract: yield* mergeRepositoryLaw(loaded.contract, repo), inherited: { path: DEFAULT_VERIFY_CONTRACT, sha256 } };
  });
}

function baselinePath(p: Prepared, opts: VerifyContractOptions): string {
  if (opts.baselineFile) return path.resolve(opts.cwd ?? process.cwd(), opts.baselineFile);
  const contractAbs = path.isAbsolute(p.loaded.path) ? p.loaded.path : path.join(p.root, p.loaded.path);
  return path.join(path.dirname(contractAbs), DEFAULT_VERIFY_BASELINE);
}

/**
 * The baseline decides which failures pass, so it gets the contract's protection: with a contract from the base
 * commit, a baseline inside the repository is read from the base commit too, never from the change under review.
 * It must have been written for this contract (same sha256), or it is refused.
 */
function loadBaseline(p: Prepared, opts: VerifyContractOptions): Verify<VerifyBaselineFailures | null> {
  return Effect.gen(function* () {
    const file = baselinePath(p, opts);
    const rel = path.relative(p.root, file).split(path.sep).join("/");
    const inside = rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
    const text =
      p.loaded.source === "base" && inside
        ? yield* gitStdout(p.root, ["cat-file", "blob", `${p.base}:${rel}`])
        : yield* Effect.flatMap(Effect.service(FsService), (fs) => fs.readText(file)).pipe(
            // eslint-disable-next-line no-restricted-syntax -- refusal-ok: NotFound is a service failure, not a refusal; no baseline file means no baseline
            Effect.catchTag("NotFound", () => Effect.succeed(null)),
          );
    return text === null ? null : yield* parseVerifyBaseline(text, file, p.loaded.sha256);
  });
}

function judgePaths(p: Prepared, changed: string[], problems: string[]): Verify<VerifyContractResult["paths"]> {
  const { allowedPaths, allowNew, forbiddenPaths } = p.loaded.contract;
  // allowed_paths is the area, forbidden_paths are deny rules (ADR-0053; no floor, ADR-0051 §7). A file outside the
  // area and forbidden is listed under both, so each half is judged on its own.
  const patterns = allowedPaths ?? (allowNew && []);
  const area = pathLaw({ areas: patterns ? [{ id: "outside_allowed_paths", source: "verify_contract", patterns, overridable: false }] : [] });
  const rules = pathLaw({ rules: [{ id: "forbidden_path", source: "verify_contract", patterns: forbiddenPaths, effect: "deny", overridable: false }] });
  const bare = (f: string): string => f.replace(/\/$/, ""), takesNew = (f: string): boolean => (allowNew ?? []).some((dir) => dir === "." || bare(f).normalize("NFC").startsWith(`${dir.normalize("NFC")}/`)); // git names an untracked repository with a slash at the end
  return Effect.map(allowNew ? gitListing(p.root, ["ls-tree", "-r", "-z", "--full-tree", "--name-only", p.fork], 512 * 1024 * 1024) : Effect.succeed([]), (there) => {
    const isNew = newTo(there);
    const outside = changed.filter((f) => judgePath(area, f) !== null && !(takesNew(f) && isNew(bare(f))));
    const [old, other] = [outside.filter(takesNew), outside.filter((f) => !takesNew(f))];
    const forbidden = changed.filter((f) => judgePath(rules, f) !== null);
    if (other.length > 0) problems.push(`${String(other.length)} changed file(s) outside allowed_paths: ${other.join(", ")}`);
    if (old.length > 0) problems.push(`${String(old.length)} changed file(s) that were there before, or in the place of one; allow_new takes new files only: ${old.join(", ")}`);
    if (forbidden.length > 0) problems.push(`forbidden path(s) changed: ${forbidden.join(", ")}`);
    return { changed, outside, forbidden };
  });
}

function judgeSize(p: Prepared, changed: string[], worktree: boolean, problems: string[]): Verify<VerifyContractResult["size"]> {
  const c = p.loaded.contract;
  const counted = changed.filter((f) => !c.sizeExclude.some((x) => patternCoversPath(x, f)));
  return Effect.map(countAddedLines(p.root, p.fork, counted, worktree), (added) => {
    if (c.maxAddedLines !== null && added > c.maxAddedLines) {
      problems.push(`${String(added)} lines added outside size.exclude, the budget is ${String(c.maxAddedLines)}`);
    }
    return { added, max: c.maxAddedLines, files: counted.length };
  });
}

function judgeRules(p: Prepared, changed: string[], worktree: boolean, problems: string[]): Verify<VerifyContractResult["rules"]> {
  return Effect.forEach(p.loaded.contract.rules, (rule) => {
    const files = changed.filter((f) => rule.files.some((x) => patternCoversPath(x, f)));
    const forbid = new RegExp(rule.forbid);
    return Effect.map(addedLinesOf(p.root, p.fork, files, worktree), (lines) => {
      const violations = lines.filter(({ text }) => text.replace(/\r$/, "").split("\r").some((l) => forbid.test(l)) || forbid.test(text)).map(({ file, line }) => ({ file, line }));
      if (violations.length > 0) {
        const why = rule.why ? ` (${rule.why})` : "";
        problems.push(`rule "${rule.name}"${why}: ${violations.map((v) => `${v.file}:${String(v.line)}`).join(", ")}`);
      }
      return { name: rule.name, why: rule.why, violations };
    });
  });
}

/** Judge the change since the base against the contract: scope, size, rules, then every check. */
export function runVerifyContract(opts: VerifyContractOptions = {}): Effect.Effect<VerifyContractResult, VerifyRefusal, VerifyEnv> {
  return Effect.gen(function* () {
    const p = yield* prepare(opts);
    const mode = opts.mode ?? "full";
    const worktree = mode === "worktree";
    const problems: string[] = [];
    if (!worktree && p.dirty) problems.push(UNCOMMITTED_PROBLEM);
    const changed = yield* changedFiles(p.root, p.fork, worktree);
    // A contract read from disk (untracked) is the one this run was handed, not part of the change it judges, so it is
    // not held to its own scope or line budget. A tracked contract comes from the base commit; edits to it stay judged.
    const own = p.loaded.source === "disk" ? path.relative(p.root, p.loaded.path).split(path.sep).join("/") : null;
    const judged = own ? changed.filter((f) => f !== own) : changed;
    const paths = yield* judgePaths(p, judged, problems);
    const size = yield* judgeSize(p, judged, worktree, problems);
    const rules = yield* judgeRules(p, changed, worktree, problems);
    const found = yield* judgeImports(p, changed, worktree, problems);
    const tests = yield* judgeTests(p, changed, worktree, problems);
    const baseline = yield* loadBaseline(p, opts);
    const checks: VerifyCheckResult[] = [];
    for (const check of p.loaded.contract.checks) {
      const run = yield* runVerifyCheck(p.root, check, mode, baseline);
      opts.onCheck?.(run);
      if (!run.result.ok) problems.push(`check "${check.name}": ${run.result.reason}`);
      checks.push(run.result);
    }
    const recordDir = opts.recordDir ? path.resolve(opts.cwd ?? process.cwd(), opts.recordDir) : undefined;
    const criticality = yield* judgeCriticality(p.loaded.contract.criticality, { root: p.root, base: p.base, fork: p.fork, head: p.head, worktree, changed, added: size.added, recordDir });
    const dependencies = yield* judgeDependencySection(p, changed, worktree, problems, opts.now);
    const { contract, ...loaded } = p.loaded;
    const result: VerifyContractResult = {
      schema: dependencies ? VERIFY_RESULT_SCHEMA_V2 : VERIFY_RESULT_SCHEMA,
      status: problems.length > 0 ? "fail" : "pass",
      mode,
      head: p.head,
      base: p.base,
      contract: { ...loaded, format: contract.format, ignored: contract.ignored },
      written: yield* nowIso,
      paths,
      size,
      rules,
      inherited: p.inherited,
      imports: found.imports,
      layers: found.layers,
      skipped: found.skipped,
      tests,
      checks,
      criticality,
      ...(dependencies ? { dependencies } : {}),
      problems,
    };
    if (!opts.sign) return result;
    // Sign exactly what the result file will hold: the JSON round trip drops keys whose value is undefined.
    const signature = yield* signReceiptMessageEffect(p.root, canonicalReceiptUtf8(JSON.parse(JSON.stringify(result)) as VerifyContractResult), "canonical_json_utf8");
    if (!signature) return yield* Effect.fail(prep(GXT_ERROR.VERIFY_SIGN_NO_KEY, "--sign needs a git signing key (git config user.signingkey, gpg.format ssh or gpg)"));
    return { ...result, signature };
  });
}

/** The dependency section when the effective contract has a policy; under enforce a hold or fail is a problem. */
function judgeDependencySection(p: Prepared, changed: string[], worktree: boolean, problems: string[], now?: string): Verify<VerifyDependencies | undefined> {
  const policy = p.loaded.contract.dependencies;
  if (!policy) return Effect.succeed(undefined);
  return Effect.gen(function* () {
    const at = now ?? (yield* nowUtcSeconds);
    const found = yield* judgeDependencies({ root: p.root, base: p.base, head: p.head, worktree, changed, policy, now: at });
    if (policy.mode === "enforce" && found.outcome !== "pass") {
      const codes = [...new Set(found.reasons.filter((r) => r.severity !== "info").map((r) => r.code))];
      problems.push(`dependencies: ${found.outcome} under mode enforce (${codes.join(", ")})`);
    }
    return found;
  });
}

/** The head tree (the working tree with --worktree) and the tree the change started from. */
function trees(p: Prepared, worktree: boolean): Verify<[SourceTree, SourceTree]> {
  return Effect.all([worktree ? diskSourceTree(p.root) : gitSourceTree(p.root, p.head), gitSourceTree(p.root, p.fork)]);
}

function judgeTests(p: Prepared, changed: string[], worktree: boolean, problems: string[]): Verify<VerifyContractResult["tests"]> {
  const rule = p.loaded.contract.tests;
  if (!rule) return Effect.succeed(null);
  return Effect.gen(function* () {
    const found = yield* evaluateTestIntegrity(rule, changed, ...(yield* trees(p, worktree)));
    problems.push(...found.problems);
    return { allow_reduction: rule.allowReduction, files: found.files, skipped: found.skipped, worse: found.worse };
  });
}

function judgeImports(p: Prepared, changed: string[], worktree: boolean, problems: string[]): Verify<ImportFindings> {
  const c = p.loaded.contract;
  if (c.imports.length === 0 && !c.layers.some((l) => l.mayNotImport.length > 0)) return Effect.succeed({ imports: [], layers: [], skipped: [] });
  return Effect.gen(function* () {
    const found = yield* evaluateImports(c, changed, ...(yield* trees(p, worktree)));
    for (const r of found.imports.filter((x) => x.violations.length > 0)) {
      const why = r.why ? ` (${r.why})` : "";
      problems.push(`import rule "${r.name}"${why}: ${r.violations.map((v) => `${v.file}:${String(v.line)} ${v.spec}`).join(", ")}`);
    }
    for (const l of found.layers.filter((x) => x.violations.length > 0)) {
      problems.push(`layer "${l.name}": ${l.violations.map((v) => `${v.file}:${String(v.line)} ${v.spec} -> ${v.target} (${v.layer})`).join(", ")}`);
    }
    return found;
  });
}

export interface VerifyBaselineReport {
  schema: typeof VERIFY_BASELINE_SCHEMA;
  base: string;
  contract_sha256: string;
  written: string;
  /** Where the baseline was written. */
  file: string;
  checks: Record<string, { exit: number | null; failures: string[] }>;
}

/** At the base, on a clean tree: record which exit0 checks already fail, and how, for later runs. */
export function writeVerifyBaseline(opts: VerifyContractOptions = {}): Effect.Effect<VerifyBaselineReport, VerifyRefusal, VerifyEnv> {
  return Effect.gen(function* () {
    const p = yield* prepare(opts);
    if (p.head !== p.base) return yield* Effect.fail(prep(GXT_ERROR.VERIFY_BASELINE_NOT_AT_BASE, `--baseline runs at the base ${p.base.slice(0, 12)}; HEAD is ${p.head.slice(0, 12)}`));
    if (p.dirty) return yield* Effect.fail(prep(GXT_ERROR.VERIFY_BASELINE_DIRTY, "--baseline needs a clean tree"));
    const checks: VerifyBaselineReport["checks"] = {};
    for (const check of p.loaded.contract.checks.filter((c) => c.expect === "exit0")) {
      const run = yield* runVerifyCheck(p.root, check, "full", null);
      opts.onCheck?.(run);
      checks[check.name] = { exit: run.result.exit, failures: run.result.failures ?? [] };
    }
    const file = baselinePath(p, opts);
    const doc = { schema: VERIFY_BASELINE_SCHEMA, base: p.base, contract_sha256: p.loaded.sha256, written: yield* nowIso, checks };
    const fs = yield* FsService;
    yield* fs.makeDirectory(path.dirname(file));
    yield* fs.writeAtomic(file, `${JSON.stringify(doc, null, 2)}\n`);
    return { ...doc, file };
  });
}

const isObject = (v: unknown): boolean => typeof v === "object" && v !== null && !Array.isArray(v);
const isText = (v: unknown): boolean => typeof v === "string", isBoolean = (v: unknown): boolean => typeof v === "boolean";
const orNull = (is: (v: unknown) => boolean) => (v: unknown): boolean => v === null || is(v);
const listOf = (is: (v: unknown) => boolean) => (v: unknown): boolean => Array.isArray(v) && v.every(is);
const withFields = (fields: Record<string, (v: unknown) => boolean>) => (v: unknown): boolean => isObject(v) && Object.entries(fields).every(([k, is]) => is((v as Record<string, unknown>)[k]));
const findings = listOf(withFields({ name: isText, violations: listOf(isObject) })), texts = listOf(isText);
/** The form of each field of a stored result, down to the lists a reader walks through; `dependencies` has a schema of its own. */
const RESULT_FORM: Record<Exclude<keyof VerifyContractResult, "dependencies">, (v: unknown) => boolean> = {
  schema: isText, status: isText, mode: isText, head: isText, base: isText, written: isText,
  contract: isObject, paths: withFields({ changed: texts, outside: texts, forbidden: texts }), size: isObject, criticality: isObject, inherited: orNull(isObject), tests: orNull(isObject), signature: isObject,
  rules: findings, imports: findings, layers: findings, checks: listOf(withFields({ name: isText, ok: isBoolean })), skipped: texts, problems: texts,
};

/** Whether a stored result passed in full mode for this HEAD and this contract, on a clean tree. */
export function checkVerifyResult(
  resultFile: string,
  opts: VerifyContractOptions & { allowedSigners?: string } = {},
): Effect.Effect<{ ok: boolean; problems: string[]; signer: string | null; result: Partial<VerifyContractResult> }, VerifyRefusal, VerifyEnv> {
  return Effect.gen(function* () {
    const p = yield* prepare(opts);
    const unreadable = (err: unknown) => prep(GXT_ERROR.VERIFY_RESULT_UNREADABLE, `cannot read result ${resultFile}: ${err instanceof Error ? err.message : String(err)}`);
    const text = yield* Effect.flatMap(Effect.service(FsService), (fs) => fs.readText(path.resolve(opts.cwd ?? process.cwd(), resultFile))).pipe(
      // eslint-disable-next-line no-restricted-syntax -- refusal-ok: an unreadable result file is the GXT_VERIFY_RESULT_UNREADABLE refusal 4.x threw
      Effect.mapError(unreadable),
    );
    const result = yield* Effect.try({ try: () => JSON.parse(text) as Partial<VerifyContractResult>, catch: unreadable });
    if (result === null || typeof result !== "object") return yield* Effect.fail(unreadable("not a JSON object"));
    const malformed = Object.entries(RESULT_FORM).flatMap(([field, is]) => (Object.hasOwn(result, field) && !is(result[field as keyof VerifyContractResult]) ? [field] : []));
    const problems = [
      malformed.length > 0 && `the result is malformed (${malformed.join(", ")})`,
      result.schema !== VERIFY_RESULT_SCHEMA && result.schema !== VERIFY_RESULT_SCHEMA_V2 && `not a ${VERIFY_RESULT_SCHEMA} or ${VERIFY_RESULT_SCHEMA_V2} result`,
      result.status !== "pass" && `the result says ${String(result.status)}`,
      result.mode !== "full" && `the result is a ${String(result.mode)} run, not a full run`,
      result.head !== p.head && `the result is for ${String(result.head).slice(0, 12)}, HEAD is ${p.head.slice(0, 12)}`,
      result.base !== p.base && `the result was measured from ${String(result.base).slice(0, 12)}, the base is ${p.base.slice(0, 12)}`,
      result.contract?.sha256 !== p.loaded.sha256 && "the contract changed after the result was written",
      p.dirty && "the tree has uncommitted changes",
      ...dependencyResultProblems(result, p),
    ].filter((x): x is string => typeof x === "string");
    let signer: string | null = null;
    if (opts.allowedSigners !== undefined) {
      const signers = path.resolve(opts.cwd ?? process.cwd(), opts.allowedSigners);
      if (!result.signature) problems.push("the result is not signed");
      else if (malformed.includes("signature")) signer = null;
      else if (result.signature.kind === "sigstore") problems.push("the result is signed keyless (Sigstore): check it with --certificate-identity");
      else {
        const signature = result.signature;
        const v = yield* verifySignatureWithAllowedSignersEffect(canonicalReceiptUtf8(result), signature, signers);
        if (v.status === "good") signer = v.principal;
        else problems.push(`the signature does not verify against ${opts.allowedSigners} (${v.status})`);
      }
    }
    return { ok: problems.length === 0, problems, signer, result };
  });
}

/**
 * The dependency section of a stored result against the effective contract: a v2 result must carry a valid section
 * for this base, head and policy revision, a v1 result none, and a contract with a policy needs the section.
 */
function dependencyResultProblems(result: Partial<VerifyContractResult>, p: Prepared): string[] {
  const has = Object.hasOwn(result, "dependencies");
  const policy = p.loaded.contract.dependencies;
  if (result.schema !== VERIFY_RESULT_SCHEMA_V2) {
    if (has) return [`a ${VERIFY_RESULT_SCHEMA} result cannot carry a dependencies section`];
    return policy ? ["the contract has a dependencies policy and the result has no dependencies section"] : [];
  }
  if (!has) return [`a ${VERIFY_RESULT_SCHEMA_V2} result must carry a dependencies section`];
  const invalid = verifyDependenciesProblem(result.dependencies);
  if (invalid) return [`the dependencies section is malformed (${invalid})`];
  const d = result.dependencies!;
  return [
    (d.base !== result.base || d.head !== result.head) && "the dependencies section names another base or head than the result",
    !policy && "the result has a dependencies section the contract does not ask for",
    policy && d.policy_revision !== dependencyPolicyRevision(policy) && "the dependencies section was judged under another policy revision",
    policy?.mode === "enforce" && d.outcome !== "pass" && `dependencies ${d.outcome} under mode enforce`,
  ].filter((x): x is string => typeof x === "string");
}

export type { VerifyBaselineFailures };

export { decodeVerifyInput, verifyFactoryCandidate } from "./factory-verify.js";
export { verifyInput, type VerifyInput } from "./factory-input.js";
