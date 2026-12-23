import { createHash } from "node:crypto";
import { Clock, Effect } from "effect";
import path from "node:path";
import { canonicalJson } from "#core/canonical-json.js";
import { parseNpmLockfile } from "#core/dependency-graph.js";
import {
  DEPENDENCY_INSTALL_SCHEMA,
  installReason,
  planFetches,
  refuses,
  type DependencyInstallReceipt,
  type InstallFetch,
  type InstallInputs,
  type InstallReason,
} from "#core/dependency-install.js";
import { dependencyPolicyRevision, type DependencyPolicy } from "#core/dependency-policy.js";
import type { VerifyDependencies } from "#core/schemas/verify-dependencies-schema.js";
import { type FsError, FsService, GitService } from "#git/services.js";
import { parseVerifyYaml } from "#verify/contract.js";
import { judgeDependencies } from "#verify/dependencies.js";
import { changedFiles, type DiffRefusal } from "#verify/diff.js";

/**
 * The plan of `gantry npm ci` (issue #355 slice 4, ADR-0062 decision 5): trusted inputs and admission, before any
 * network access or npm run. The policy is the base commit's `verify.yaml` section only (no task contract), and the
 * head lockfile is judged by the slice-3 reader, which reads approvals, allowed signers, the base graph and the
 * baseline from the base commit, whether or not the change touched the lockfile. The result is serializable data:
 * the inputs digests, the admitted artifact set and the admission section, which is what a broker would bind as the
 * `dependency.materialize` resource (ADR-0063 section 9). The executor re-checks the digests before materializing.
 */

export interface NpmCiRequest {
  /** A directory inside the repository. */
  root: string;
  /** The project directory, relative to `root`; it holds the lockfile and receives `node_modules`. */
  dir: string;
  /** The base commit (or a ref naming it) whose policy and approvals are the authority. */
  base: string;
  /** Run approved install scripts unconfined and label the receipt `audit` (never under a prevention claim). */
  auditUnconfinedScripts: boolean;
  /** UTC timestamp approvals are judged at; the clock by default. */
  now?: string;
}

export interface NpmCiPlan {
  request: NpmCiRequest;
  /** Absolute path of the repository top level. */
  top: string;
  base: string;
  head: string;
  directory: string;
  lockfile: string;
  lockText: string;
  manifestText: string | null;
  policy: DependencyPolicy;
  inputs: InstallInputs;
  admission: VerifyDependencies;
  fetches: InstallFetch[];
}

export type NpmCiPlanned = { plan: NpmCiPlan; receipt: null } | { plan: null; receipt: DependencyInstallReceipt };

const VERIFY_YAML = "verify.yaml";
const ALLOWED_SIGNERS = ".gitagent/foreman/PLANNER.signing.pub";
const LOCKFILES = ["npm-shrinkwrap.json", "package-lock.json"];

const sha256 = (data: string | Buffer): string => createHash("sha256").update(data).digest("hex");
const posixJoin = (dir: string, name: string): string => (dir === "." ? name : `${dir}/${name}`);

/** A receipt with the fixed no-prevention fields and empty defaults. */
export function installReceipt(fields: Partial<DependencyInstallReceipt> & { reasons: InstallReason[] }): DependencyInstallReceipt {
  return {
    schema: DEPENDENCY_INSTALL_SCHEMA,
    outcome: refuses(fields.reasons) ? "refused" : "installed",
    enforcement: "enforce",
    prevention: false,
    preventive_capability: null,
    direct_installers_blocked: false,
    base: null,
    head: null,
    directory: ".",
    lockfile: null,
    inputs: null,
    npm: null,
    admission: null,
    packages: [],
    scripts: [],
    ...fields,
  };
}

/** What a plan step fails with: git and file reads (MSN-0456). */
export type PlanError = DiffRefusal | FsError;
type Step<A> = Effect.Effect<A, PlanError, GitService | FsService>;

function readOrNull(abs: string): Effect.Effect<string | null, never, FsService> {
  // eslint-disable-next-line no-restricted-syntax -- refusal-ok: an unreadable input is a missing one, as before
  return Effect.flatMap(Effect.service(FsService), (fsys) => Effect.orElseSucceed(fsys.readText(abs), () => null));
}

const exists = (abs: string): Effect.Effect<boolean, FsError, FsService> => Effect.flatMap(Effect.service(FsService), (fsys) => Effect.map(fsys.stat(abs, { follow: true }), (k) => k !== null));

/** git's run; one that did not reach an exit reads as a failed one, as gitRun's did. */
function gitTry(top: string, args: string[]): Effect.Effect<{ ok: boolean; stdout: string }, never, GitService> {
  return Effect.flatMap(Effect.service(GitService), (git) =>
    // eslint-disable-next-line no-restricted-syntax -- refusal-ok: a broken git run is a failed read, never a crash
    Effect.orElseSucceed(git.run(top, args), () => ({ ok: false, stdout: "" })),
  );
}

function revParse(top: string, ref: string): Effect.Effect<string | null, never, GitService> {
  return Effect.map(gitTry(top, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]), (r) => (r.ok ? r.stdout.trim() : null));
}

type Policy = { policy: DependencyPolicy; verifyYaml: string } | { reason: InstallReason };

/** The `dependencies` section of the base commit's `verify.yaml`, the only authority (ADR-0062 owner decision 2). */
function basePolicy(top: string, base: string): Effect.Effect<Policy, never, GitService> {
  return Effect.gen(function* () {
    const r = yield* gitTry(top, ["cat-file", "blob", `${base}:${VERIFY_YAML}`]);
    if (!r.ok) return { reason: installReason("policy_missing", "hold", VERIFY_YAML, `the base commit has no ${VERIFY_YAML}`) };
    // eslint-disable-next-line no-restricted-syntax -- refusal-ok: an invalid base policy is the policy_invalid reason
    const parsed = yield* Effect.result(parseVerifyYaml(r.stdout));
    if (parsed._tag === "Failure") return { reason: installReason("policy_invalid", "hold", VERIFY_YAML, parsed.failure.message) };
    const policy = parsed.success.dependencies;
    if (!policy) return { reason: installReason("policy_missing", "hold", VERIFY_YAML, `the base ${VERIFY_YAML} has no dependencies section`) };
    return { policy, verifyYaml: r.stdout };
  });
}

/** Digests of every input the admission read: the policy, approvals and signers at base, the lockfile and manifest on disk. */
function inputsAt(top: string, base: string, policy: DependencyPolicy, verifyYaml: string, lockText: string, manifestText: string | null): Effect.Effect<InstallInputs, never, GitService> {
  return Effect.gen(function* () {
    const listed = yield* gitTry(top, ["ls-tree", "-r", "-z", "--full-tree", base, "--", ...policy.approvalRefs]);
    const approvals = (listed.ok ? listed.stdout.split("\0").filter(Boolean) : []).map((l) => [l.slice(l.indexOf("\t") + 1), l.slice(0, l.indexOf("\t"))]);
    const signers = yield* gitTry(top, ["cat-file", "blob", `${base}:${ALLOWED_SIGNERS}`]);
    return {
      verify_yaml: sha256(verifyYaml),
      policy_revision: dependencyPolicyRevision(policy),
      lockfile: sha256(lockText),
      manifest: manifestText === null ? null : sha256(manifestText),
      approvals: sha256(canonicalJson(approvals)),
      allowed_signers: signers.ok ? sha256(signers.stdout) : null,
    };
  });
}

/** The lockfile npm would read in `projectDir`: the first of LOCKFILES there. */
function lockfileIn(projectDir: string): Step<string | undefined> {
  return Effect.gen(function* () {
    for (const name of LOCKFILES) if (yield* exists(path.join(projectDir, name))) return name;
    return undefined;
  });
}

/**
 * The inputs as they are now, for the check-before-use: the base ref must still name the same commit, and every
 * digest must be unchanged. Returns the names of the inputs that changed (empty when none did).
 */
export function changedInputs(plan: NpmCiPlan): Step<string[]> {
  return Effect.gen(function* () {
    const base = yield* revParse(plan.top, plan.request.base);
    if (base !== plan.base) return ["base"];
    const p = yield* basePolicy(plan.top, base);
    if ("reason" in p) return ["verify_yaml"];
    const projectDir = path.join(plan.top, ...plan.directory.split("/").filter((s) => s !== "."));
    const selected = yield* lockfileIn(projectDir);
    const lockText = selected === path.basename(plan.lockfile) ? yield* readOrNull(path.join(projectDir, selected)) : null;
    if (lockText === null) return ["lockfile"];
    const now = yield* inputsAt(plan.top, base, p.policy, p.verifyYaml, lockText, yield* readOrNull(path.join(projectDir, "package.json")));
    return (Object.keys(now) as (keyof InstallInputs)[]).filter((k) => now[k] !== plan.inputs[k]);
  });
}

interface Located {
  top: string;
  base: string;
  head: string;
  directory: string;
}

function locate(req: NpmCiRequest): Step<Located | InstallReason> {
  return Effect.gen(function* () {
    const fsys = yield* FsService;
    const t = yield* gitTry(path.resolve(req.root), ["rev-parse", "--show-toplevel"]);
    if (!t.ok || !t.stdout.trim()) return installReason("not_a_repository", "hold", null, "not inside a git work tree");
    const top = yield* fsys.realPath(t.stdout.trim());
    const base = yield* revParse(top, req.base);
    if (base === null) return installReason("base_invalid", "hold", null, `base ${req.base} does not name a commit`);
    const head = yield* revParse(top, "HEAD");
    if (head === null) return installReason("base_invalid", "hold", null, "the repository has no commit at HEAD");
    const abs = path.resolve(req.root, req.dir);
    const rel = path.relative(top, (yield* exists(abs)) ? yield* fsys.realPath(abs) : abs).split(path.sep).join("/");
    if (rel.startsWith("..") || path.isAbsolute(rel)) return installReason("directory_outside_repository", "hold", req.dir, "the project directory is outside the repository");
    return { top, base, head, directory: rel === "" ? "." : rel };
  });
}

/** Plan an install: trusted inputs, then admission of the head lockfile. Refuses before any network access or npm run. */
export function planNpmCi(req: NpmCiRequest): Step<NpmCiPlanned> {
  return Effect.gen(function* () {
    const refused = (reasons: InstallReason[], fields: Partial<DependencyInstallReceipt> = {}): NpmCiPlanned => ({ plan: null, receipt: installReceipt({ ...fields, reasons }) });
    const where = yield* locate(req);
    if ("code" in where) return refused([where], { directory: req.dir });
    const { top, base, head, directory } = where;
    const at = { base, head, directory };
    const p = yield* basePolicy(top, base);
    if ("reason" in p) return refused([p.reason], at);
    const { policy, verifyYaml } = p;
    const projectDir = path.join(top, ...directory.split("/").filter((s) => s !== "."));
    const name = yield* lockfileIn(projectDir);
    if (!name) return refused([installReason("lockfile_missing", "hold", directory, "no npm-shrinkwrap.json or package-lock.json in the project directory")], at);
    // npm ci needs a package.json; without one npm would walk up to a parent folder's package.json and .npmrc.
    if (!(yield* exists(path.join(projectDir, "package.json")))) return refused([installReason("manifest_missing", "hold", directory, "no package.json in the project directory; npm ci needs one")], at);
    const lockfile = posixJoin(directory, name);
    const read = Effect.all({ lockText: Effect.map(readOrNull(path.join(projectDir, name)), (t) => t ?? ""), manifestText: readOrNull(path.join(projectDir, "package.json")) });
    const before = yield* read;
    const inputs = yield* inputsAt(top, base, policy, verifyYaml, before.lockText, before.manifestText);
    const enforcement = policy.mode === "audit" ? "audit" : "enforce";
    const now = req.now ?? new Date(yield* Clock.currentTimeMillis).toISOString().replace(/\.\d{3}Z$/, "Z");
    const changed = yield* changedFiles(top, base, true);
    const admission = yield* judgeDependencies({ root: top, base, head, worktree: true, changed, policy, now, judge: [lockfile] });
    const fields = { ...at, lockfile, inputs, admission, enforcement } as const;
    const after = yield* read;
    if (after.lockText !== before.lockText || after.manifestText !== before.manifestText) {
      return refused([installReason("inputs_changed", "hold", lockfile, "the lockfile or package.json changed while admission read it")], fields);
    }
    if (admission.outcome !== "pass") {
      const codes = [...new Set(admission.reasons.filter((r) => r.severity !== "info").map((r) => r.code))].join(", ");
      return refused([installReason("admission_not_pass", admission.outcome === "fail" ? "fail" : "hold", lockfile, `dependency admission is ${admission.outcome} (${codes}); nothing was fetched`)], fields);
    }
    const graph = parseNpmLockfile(before.lockText, { ...(before.manifestText === null ? {} : { manifest: before.manifestText }), limits: policy.limits });
    if (graph.status !== "ok") return refused([installReason("admission_not_pass", "hold", lockfile, graph.detail)], fields);
    const { fetches, reasons } = planFetches(graph.graph, before.lockText, policy.registries);
    if (refuses(reasons)) return refused(reasons, fields);
    return { plan: { request: req, top, base, head, directory, lockfile, lockText: before.lockText, manifestText: before.manifestText, policy, inputs, admission, fetches }, receipt: null };
  });
}
