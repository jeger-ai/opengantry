import { admissionDigest } from "#core/admission.js";
import path from "node:path";
import { Effect, Semaphore } from "effect";
import { runBridgePromise } from "#core/run-bridge.js";
import { PlatformLive } from "#git/platform.js";
import { FsFailed, type FsError, FsService, type GitService, ProcBroken, ProcService } from "#git/services.js";
import { parseNpmLockfile, type NpmGraph, type NpmGraphNode } from "#core/dependency-graph.js";
import {
  boundedEnvironmentProblem,
  checkIntegrity,
  installReason,
  layoutFindings,
  refuses,
  tarballFindings,
  type BoundedEnvironmentClaim,
  type DependencyInstallReceipt,
  type InstallFetch,
  type InstallPackage,
  type InstallReason,
  type InstallScriptRun,
  type LayoutListing,
} from "#core/dependency-install.js";
import { nodeTarProblem } from "#core/dependency-tarball.js";
import { FETCH_DEFAULTS, fetchTarball } from "./fetch.js";
import { isolatedNpm, tightenLimit, type IsolatedNpm, type NpmRun } from "./npm.js";
import { changedInputs, installReceipt, planNpmCi, type NpmCiPlan, type NpmCiRequest, type PlanError } from "./plan.js";

/**
 * Enforce the policy's npm pin, inspect the admitted tarballs and recheck inputs before offline installation.
 * Only a verified layout is published. Direct installers are outside this adapter's enforcement boundary.
 */

/** An environment for approved lifecycle scripts; it counts only when its capability cell is proven `prevention`. */
export interface BoundedEnvironment extends BoundedEnvironmentClaim {
  runScripts(projectDir: string, npm: IsolatedNpm): Effect.Effect<NpmRun>;
}

export interface ExecuteOptions {
  /** Extra trusted CA certificates (PEM) for the registry fetch. */
  ca?: string;
  environment?: BoundedEnvironment | null;
  limits?: { fetchIdleMs?: number; fetchDeadlineMs?: number; npmTimeoutMs?: number }; // tighter time limits (tests, MSN-0393): each only lowers its default
}

const FETCH_CONCURRENCY = 8;
const LAYOUT_MAX_ENTRIES = 200_000;

function lastLine(text: string): string {
  return text.trim().split("\n").filter(Boolean).slice(-3).join(" | ");
}

type Io<A> = Effect.Effect<A, FsError, FsService>;

/** List the package folders, `.bin` links and stray entries under `project/node_modules`, following no symlink. */
function readLayout(project: string): Io<LayoutListing> {
  return Effect.gen(function* () {
    const fsys = yield* FsService;
    const out: LayoutListing = { packages: [], bins: [], other: [] };
    const realProject = yield* fsys.realPath(project);
    let seen = 0;
    const abs = (rel: string) => path.join(project, ...rel.split("/"));
    const kind = (rel: string) => fsys.stat(abs(rel));
    const manifest = (rel: string) =>
      // eslint-disable-next-line no-restricted-syntax -- refusal-ok: an unreadable package.json is a null name and version, a mismatch
      Effect.map(Effect.orElseSucceed(fsys.readText(path.join(abs(rel), "package.json")), () => null), (text) => {
        try {
          const m = JSON.parse(text ?? "null") as { name?: unknown; version?: unknown } | null;
          return { name: typeof m?.name === "string" ? m.name : null, version: typeof m?.version === "string" ? m.version : null };
        } catch {
          return { name: null, version: null };
        }
      });
    const pkg = (rel: string, k: string | null): Io<void> =>
      Effect.gen(function* () {
        if (k === "symlink") return void out.packages.push({ location: rel, name: null, version: null, symlink: true });
        if (k !== "directory") return void out.other.push(rel);
        out.packages.push({ location: rel, ...(yield* manifest(rel)), symlink: false });
        const nested = `${rel}/node_modules`;
        if ((yield* kind(nested)) === "directory") yield* visit(nested);
      });
    const bins = (rel: string): Io<void> =>
      Effect.gen(function* () {
        for (const name of yield* fsys.readDirectory(abs(rel))) {
          const link = `${rel}/${name}`;
          let target: string | null = null;
          if ((yield* kind(link)) === "symlink") {
            // eslint-disable-next-line no-restricted-syntax -- refusal-ok: a dangling bin link has no target
            const real = yield* Effect.orElseSucceed(fsys.realPath(abs(link)), () => null);
            const t = real === null ? null : path.relative(realProject, real).split(path.sep).join("/");
            target = t === null || t.startsWith("..") || path.isAbsolute(t) ? null : t;
          }
          out.bins.push({ path: link, target });
        }
      });
    const visit = (nm: string): Io<void> =>
      Effect.gen(function* () {
        for (const name of yield* fsys.readDirectory(abs(nm))) {
          if (++seen > LAYOUT_MAX_ENTRIES) return yield* Effect.fail(new FsFailed({ path: abs(nm), message: `more than ${String(LAYOUT_MAX_ENTRIES)} entries under node_modules` }));
          const rel = `${nm}/${name}`;
          const k = yield* kind(rel);
          if (name === ".bin" && k === "directory") yield* bins(rel);
          else if (name === ".package-lock.json" && nm === "node_modules" && k === "file") continue;
          else if (name.startsWith("@") && k === "directory") for (const sub of yield* fsys.readDirectory(abs(rel))) yield* pkg(`${rel}/${sub}`, yield* kind(`${rel}/${sub}`));
          else yield* pkg(rel, k);
        }
      });
    if ((yield* kind("node_modules")) !== null) yield* visit("node_modules");
    return out;
  });
}

interface Run {
  plan: NpmCiPlan;
  graph: NpmGraph;
  work: string;
  npm: IsolatedNpm;
  reasons: InstallReason[];
  packages: InstallPackage[];
  scripts: InstallScriptRun[];
  tarballs: string[];
}

/**
 * Fetch one tarball to disk, then verify and inspect it. The read, verification and inspection hold `inspecting`, so
 * across the fetch pool only one tarball is in memory at a time; a refused tarball's file is removed.
 */
function acquireOne(r: Run, f: InstallFetch, file: string, nodes: Map<string, NpmGraphNode>, opts: ExecuteOptions, inspecting: Semaphore.Semaphore): Io<{ entry: InstallPackage; reasons: InstallReason[]; file: string | null }> {
  return Effect.gen(function* () {
    const fsys = yield* FsService;
    const entry: InstallPackage = { location: f.location, name: f.name, version: f.version, integrity: f.integrity, outcome: "refused", install_scripts: [] };
    const refused = (...reasons: InstallReason[]) => Effect.as(fsys.remove(file), { entry, reasons, file: null });
    const got = yield* fetchTarball(f.resolved, file, { ...FETCH_DEFAULTS, timeoutMs: tightenLimit(FETCH_DEFAULTS.timeoutMs, opts.limits?.fetchIdleMs), deadlineMs: tightenLimit(FETCH_DEFAULTS.deadlineMs, opts.limits?.fetchDeadlineMs), registries: r.plan.policy.registries, ...(opts.ca ? { ca: opts.ca } : {}) });
    if (!got.ok) return yield* refused(installReason(got.code, got.code === "url_credentials" ? "fail" : "hold", f.location, `${f.resolved}: ${got.detail}`));
    const found = yield* inspecting.withPermits(1)(
      Effect.gen(function* () {
        const bytes = yield* fsys.readBytes(file);
        const integrity = checkIntegrity(f.integrity, bytes);
        if (integrity.status !== "match") return [installReason(`integrity_${integrity.status}`, "hold", f.location, integrity.detail)];
        const inspected = r.npm.inspectTarball(bytes);
        if (!inspected.ok) return [installReason("tarball_malformed", "hold", f.location, inspected.detail)];
        return tarballFindings(f, nodes.get(f.location)!, inspected.contents);
      }),
    );
    if (Array.isArray(found)) return yield* refused(...found);
    entry.install_scripts = found.installScripts;
    if (found.reasons.length > 0) return yield* refused(...found.reasons);
    entry.outcome = "verified";
    return { entry, reasons: [], file };
  });
}

/** Steps 2 and 3: fetch, verify and inspect every tarball, and decide the lifecycle scripts. */
function acquire(r: Run, opts: ExecuteOptions): Io<void> {
  return Effect.gen(function* () {
    const fsys = yield* FsService;
    const nodes = new Map<string, NpmGraphNode>(r.graph.nodes.map((n) => [n.location, n]));
    const dir = path.join(r.work, "tarballs");
    yield* fsys.makeDirectory(dir);
    const inspecting = yield* Semaphore.make(1);
    const indexed = r.plan.fetches.map((f, i) => ({ f, file: path.join(dir, `${String(i)}.tgz`) }));
    const results = yield* Effect.forEach(indexed, ({ f, file }) => acquireOne(r, f, file, nodes, opts, inspecting), { concurrency: FETCH_CONCURRENCY });
    for (const { entry, reasons, file } of results) {
      r.packages.push(entry);
      r.reasons.push(...reasons);
      if (file !== null) r.tarballs.push(file);
    }
    if (refuses(r.reasons)) return;
    const scripted = r.packages.filter((p) => p.install_scripts.length > 0);
    if (scripted.length === 0 || r.plan.request.auditUnconfinedScripts) return;
    const problem = boundedEnvironmentProblem(opts.environment ?? null);
    if (problem === null) return;
    for (const p of scripted) {
      r.scripts.push({ location: p.location, scripts: p.install_scripts, status: "refused" });
      r.reasons.push(installReason("capability_unproven", "hold", p.location, `approved ${p.install_scripts.join(", ")} not run: ${problem}; --audit-unconfined-scripts runs it unconfined and labels the receipt audit`));
    }
  });
}

/** Step 5: materialize from the verified cache in a staging directory, then run approved scripts if allowed. */
function materialize(r: Run, opts: ExecuteOptions, staging: string): Io<void> {
  return Effect.gen(function* () {
    const fsys = yield* FsService;
    const added = yield* r.npm.cacheAdd(r.tarballs);
    if (added.status !== 0) return void r.reasons.push(installReason("npm_failed", "hold", null, `npm cache add: ${lastLine(added.stderr)}`));
    yield* fsys.makeDirectory(staging);
    yield* fsys.writeAtomic(path.join(staging, path.basename(r.plan.lockfile)), r.plan.lockText);
    if (r.plan.manifestText !== null) yield* fsys.writeAtomic(path.join(staging, "package.json"), r.plan.manifestText);
    const ci = yield* r.npm.ciOffline(staging);
    if (ci.status !== 0) return void r.reasons.push(installReason("npm_failed", "hold", null, `npm ci --offline --ignore-scripts: ${lastLine(ci.stderr)}`));
    if (!(yield* checkLayout(r, staging))) return;
    // Only packages npm placed: an optional platform package it left out (skipped) ran nothing.
    const scripted = r.packages.filter((p) => p.outcome === "materialized" && p.install_scripts.length > 0);
    if (scripted.length === 0) return;
    const env = opts.environment ?? null;
    const confined = !r.plan.request.auditUnconfinedScripts && env !== null && boundedEnvironmentProblem(env) === null;
    const ran = yield* (confined ? env.runScripts(staging, r.npm) : r.npm.rebuildUnconfined(staging));
    const status = ran.status === 0 ? "ran" : "failed";
    for (const p of scripted) r.scripts.push({ location: p.location, scripts: p.install_scripts, status });
    if (!confined) r.reasons.push(installReason("scripts_ran_unconfined", "info", null, "--audit-unconfined-scripts: approved install scripts ran without confinement; this result is audit-only"));
    if (ran.status !== 0) return void r.reasons.push(installReason("scripts_failed", "hold", null, lastLine(ran.stderr)));
    yield* checkLayout(r, staging);
  });
}

function checkLayout(r: Run, project: string): Effect.Effect<boolean, never, FsService> {
  return Effect.gen(function* () {
    // eslint-disable-next-line no-restricted-syntax -- refusal-ok: an unreadable layout is the layout_unexpected reason
    const listing = yield* Effect.result(readLayout(project));
    if (listing._tag === "Failure") {
      r.reasons.push(installReason("layout_unexpected", "hold", null, listing.failure.message));
      return false;
    }
    const { reasons, skipped } = layoutFindings(r.graph, listing.success);
    r.reasons.push(...reasons);
    for (const p of r.packages) if (p.outcome === "verified" || p.outcome === "materialized" || p.outcome === "skipped") p.outcome = skipped.includes(p.location) ? "skipped" : "materialized";
    return reasons.length === 0;
  });
}

/** Step 6: replace the project's `node_modules` with the staged one, as `npm ci` replaces it. */
function place(r: Run, staging: string): Io<void> {
  return Effect.gen(function* () {
    const fsys = yield* FsService;
    const project = path.join(r.plan.top, ...r.plan.directory.split("/").filter((s) => s !== "."));
    const target = path.join(project, "node_modules");
    const staged = path.join(staging, "node_modules");
    yield* fsys.remove(target, { recursive: true });
    if ((yield* fsys.stat(staged, { follow: true })) === null) yield* fsys.makeDirectory(staged);
    yield* fsys.move(staged, target);
    if (!(yield* checkLayout(r, project))) yield* fsys.remove(target, { recursive: true });
  });
}

/** Execute a plan. Every refusal before step 6 leaves the project's `node_modules` untouched (MSN-0456: an Effect). */
export function executeNpmCi(plan: NpmCiPlan, opts: ExecuteOptions = {}): Effect.Effect<DependencyInstallReceipt, FsError | PlanError, FsService | ProcService | GitService> {
  return Effect.scoped(
    Effect.gen(function* () {
      const fsys = yield* FsService;
      const work = yield* fsys.mkdtempScoped("gantry-npm-ci-");
      const graph = parseNpmLockfile(plan.lockText, { ...(plan.manifestText === null ? {} : { manifest: plan.manifestText }), limits: plan.policy.limits });
      const npm = yield* isolatedNpm(path.join(work, "npm"), plan.policy.registries[0], plan.top, process.execPath, opts.limits?.npmTimeoutMs);
      const r: Run = { plan, graph: graph.status === "ok" ? graph.graph : (null as never), work, npm, reasons: [], packages: [], scripts: [], tarballs: [] };
      const pinned = plan.policy.npm.npmVersion;
      let found: string | null = null;
      if (graph.status !== "ok") r.reasons.push(installReason("admission_not_pass", "hold", plan.lockfile, graph.detail));
      else {
        found = yield* npm.version();
        const tarProblem = npm.path === null ? null : nodeTarProblem(npm.tarVersion());
        if (npm.nodeInRepository) r.reasons.push(installReason("npm_not_found", "hold", null, `the running node (${process.execPath}) is inside the repository; no npm is run with it`));
        else if (npm.path === null) r.reasons.push(installReason("npm_not_found", "hold", null, "no npm beside the running node or on PATH outside the repository and node_modules/.bin"));
        else if (found !== pinned) r.reasons.push(installReason("npm_version_mismatch", "hold", npm.path, `the policy pins npm ${pinned}; ${npm.path} is ${found ?? "unreadable"}. No other version is used.`));
        else if (tarProblem !== null) r.reasons.push(installReason("npm_tar_unverified", "hold", npm.path, tarProblem));
      }
      if (!refuses(r.reasons)) yield* acquire(r, opts);
      if (!refuses(r.reasons)) {
        const changed = yield* changedInputs(plan);
        if (changed.length > 0) r.reasons.push(installReason("inputs_changed", "hold", plan.lockfile, `changed since admission: ${changed.join(", ")}; nothing was materialized`));
      }
      const staging = path.join(work, "project");
      if (!refuses(r.reasons)) yield* materialize(r, opts, staging);
      if (!refuses(r.reasons)) yield* place(r, staging);
      const unconfined = r.scripts.some((s) => s.status !== "refused") && r.reasons.some((x) => x.code === "scripts_ran_unconfined");
      return installReceipt({
        enforcement: plan.policy.mode === "audit" || unconfined ? "audit" : "enforce",
        base: plan.base,
        head: plan.head,
        directory: plan.directory,
        lockfile: plan.lockfile,
        inputs: plan.inputs,
        npm: { pinned, found },
        admission: plan.admission,
        packages: r.packages,
        scripts: r.scripts,
        reasons: r.reasons,
      });
    }),
  );
}

/** Plan, then execute when the plan admits. */
export function runNpmCi(req: NpmCiRequest, opts: ExecuteOptions = {}): Effect.Effect<DependencyInstallReceipt, FsError | PlanError, FsService | ProcService | GitService> {
  return Effect.flatMap(planNpmCi(req), (planned) => (planned.plan ? executeNpmCi(planned.plan, opts) : Effect.succeed(planned.receipt)));
}

/** git in the broker worker; a failed clone or checkout ends the worker, as execFileSync's throw did. */
function gitMust(args: string[]): Effect.Effect<void, ProcBroken, ProcService> {
  return Effect.flatMap(Effect.service(ProcService), (proc) =>
    Effect.flatMap(proc.run("/usr/bin/git", args), (r) =>
      r.status === 0 ? Effect.void : Effect.fail(new ProcBroken({ command: `git ${args[0] ?? ""}`, message: `git ${args[0] ?? ""} exited ${String(r.status)}`, stderr: new TextDecoder().decode(r.stderr) })),
    ),
  );
}

/** Credential-free broker worker. The operator selects the immutable base. The caller supplies only the three resource digests. */
function brokerInstall(base: string, resource: unknown) {
  return Effect.gen(function* () {
    const fsys = yield* FsService;
    yield* gitMust(["clone", "--quiet", "--no-checkout", "--", "/policy.bundle", "project"]);
    yield* Effect.sync(() => process.chdir("project"));
    yield* gitMust(["checkout", "--quiet", "--detach", base]);
    for (const name of ["package-lock.json", "npm-shrinkwrap.json", "package.json"]) {
      yield* fsys.remove(name);
      const supplied = path.join("/work", name);
      if ((yield* fsys.stat(supplied, { follow: true })) !== null) yield* fsys.writeAtomic(name, yield* fsys.readBytes(supplied));
    }
    const planned = yield* planNpmCi({ root: process.cwd(), dir: ".", base, auditUnconfinedScripts: false });
    let receipt = planned.receipt;
    const plan = planned.plan;
    if (plan) {
      const graphDigest = plan.admission.lockfiles.find((l) => l.path === plan.lockfile)?.head_graph;
      const expected = { ecosystem: "npm", graphDigest, artifactSetDigest: admissionDigest(plan.fetches), permittedScriptsDigest: admissionDigest([]) };
      if (plan.policy.mode !== "enforce" || plan.fetches.some((f) => f.installScript) || admissionDigest(resource) !== admissionDigest(expected)) {
        return { verdict: "refused", reason: "dependency_binding_refused", receiptDigest: null };
      }
      receipt = yield* executeNpmCi(plan);
    }
    if (!receipt) return yield* Effect.die(new Error("missing dependency install receipt"));
    return { verdict: receipt.outcome, reason: receipt.reasons[0]?.code ?? receipt.outcome, receiptDigest: admissionDigest(receipt) };
  });
}

if (import.meta.main) {
  const [base, identity] = process.argv.slice(2);
  if (!base || !identity) throw new Error("missing broker input");
  process.stdout.write(JSON.stringify(await runBridgePromise(brokerInstall(base, JSON.parse(identity)), PlatformLive)));
}
