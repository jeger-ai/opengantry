import { cageGit } from "./cage-host-git.js";
import { Effect } from "effect";
import { REL_MANIFEST_JSON, REL_MANIFEST_YAML } from "#core/constants.js";
import { LAW_FILES, selectLawFileSource } from "#core/law-file.js";
import { parseManifestSource } from "#core/manifest.js";
import type { GxtErrorCode } from "#core/error-codes.js";
import { isRefusal, refusal, type Refusal } from "#core/refusal.js";
import { GitService } from "#git/services.js";
import { CAGE_CONFIG_FILE, EMPTY_CAGE_CONFIG, parseCageConfigText, type CageConfig } from "./cage-config.js";
import { changedPathsInRangeEffect, undonePathsEffect } from "./cage-push-guard.js";
import { type CageReport, cageScopeReport, cageScopeText } from "./cage-report.js";
import { newToCommit } from "./cage-scope.js";
import {
  assembleCagePlan,
  cageManifestZones,
  cageSyncStep,
  canonicalCageRoot,
  classifyKnowing,
  type CagePlan,
  type CagePlanOptions,
  type CageRuleId,
  type CageRuleMode,
  type CageRuleSource,
} from "./cage-rules.js";

const CAGE_CHECK_SCHEMA = "gantry.cage-check.v1" as const;

/** What `gantry cage check` cannot see; printed with every result. */
const CAGE_CHECK_LIMITS: readonly string[] = [
  "Checks committed history in base..head only: uncommitted and untracked changes are not seen.",
  "Rules come from the base commit: .cage.yaml or manifest changes in the range apply once they are merged.",
  "Paths under .git are never committed; git control shows up only for a core.hooksPath inside the repo.",
  "Not an attestation receipt: it reports which protected paths changed, not who changed them or why.",
];

export interface CageCheckChange {
  path: string;
  rule: CageRuleId;
  source: CageRuleSource;
  /** `revert`: fails the check. `report`: listed, never fails it (unfrozen lockfiles, `.cage.yaml` report entries). */
  mode: CageRuleMode;
}

/** Digest-only result of `gantry cage check`: paths and rules, never file bodies or diffs. */
export interface CageCheckReport {
  report_schema: typeof CAGE_CHECK_SCHEMA;
  status: "clean" | "violations";
  exit_code: 0 | 3;
  root: string;
  base: string;
  head: string;
  /** The commit the rules were read from (always the base). */
  rules_ref: string;
  commits: number;
  manifest_zones: number;
  cage_config: { present: boolean; entries: number };
  /** `revert` when dependencies are frozen (base `.cage.yaml` `dependencies: revert` or `--lock-deps`). */
  dependencies: CageRuleMode;
  /** Allowed-area globs (base `.cage.yaml` `allow_only:`, then `--allow-only`) and their sources; null without a scope. */
  scope: string[] | null;
  scope_sources: CageReport["scope_sources"];
  changes: CageCheckChange[];
  limits: readonly string[];
}

export interface CageCheckOptions {
  base: string;
  /** Default `HEAD`. */
  head?: string;
  cwd?: string;
  /** `--lock-deps`: freeze dependencies on top of the base commit's rules (only tightens). */
  lockDeps?: boolean;
  /** `--allow-only <glob>`: narrow the base commit's scope, or set one (only tightens). */
  allowOnly?: readonly string[];
  /** `--allow-new <dir>`: files the base commit does not have may be added under these folders. */
  allowNew?: readonly string[];
}

function checkError(code: GxtErrorCode, message: string, hint?: string): Refusal {
  return refusal(code, `cage check: ${message}`, { hint, exitCode: 2 });
}

function repoRoot(cwd: string): Effect.Effect<string, Refusal, GitService> {
  return Effect.flatMap(cageGit(cwd, ["rev-parse", "--show-toplevel"]), (r) => {
    const top = r.stdout.trim();
    if (!r.ok || !top) return Effect.fail(checkError("GXT_CAGE_CHECK_NOT_GIT", "not inside a git work tree", "Run it from the repository you want to check."));
    return Effect.succeed(canonicalCageRoot(top));
  });
}

function resolveRef(root: string, flag: string, ref: string): Effect.Effect<string, Refusal, GitService> {
  return Effect.flatMap(cageGit(root, ["rev-parse", "--verify", `${ref}^{commit}`]), (r) => {
    const sha = r.ok ? r.stdout.trim() : "";
    if (sha) return Effect.succeed(sha);
    return Effect.fail(
      checkError(
        "GXT_CAGE_CHECK_REF_INVALID",
        `${flag} ${ref} does not resolve to a commit`,
        "In CI, fetch full history (actions/checkout fetch-depth: 0) so the base commit is present.",
      ),
    );
  });
}

/**
 * A file's text as committed at `rev`, or null when the commit does not have it. Anything else fails: a failed
 * read is not a missing file, which would drop that commit's rules (MSN-0389).
 */
function committedText(root: string, rev: string, rel: string): Effect.Effect<string | null, Refusal, GitService> {
  return Effect.service(GitService).pipe(
    Effect.flatMap((g) => g.blobAt(root, rev, rel)),
    // eslint-disable-next-line no-restricted-syntax -- refusal-ok: a failed read becomes the rules refusal, with git's first line
    Effect.mapError((e) =>
      checkError("GXT_CAGE_CHECK_RULES_INVALID", `${rel} at ${rev.slice(0, 12)} is not a readable file: ${(e.message.trim() || "git ls-tree failed").split("\n")[0] ?? ""}`),
    ),
  );
}

function zonesAt(root: string, rev: string): Effect.Effect<string[], Refusal, GitService> {
  return Effect.gen(function* () {
    const yaml = yield* committedText(root, rev, REL_MANIFEST_YAML);
    const json = yield* committedText(root, rev, REL_MANIFEST_JSON);
    return yield* cageSyncStep(() => zonesFrom(rev, yaml, json));
  });
}

function zonesFrom(rev: string, yaml: string | null, json: string | null): string[] {
  if (yaml === null && json === null) return [];
  try {
    const source = selectLawFileSource(LAW_FILES.manifest, yaml, json);
    return source ? cageManifestZones(parseManifestSource(source)) : [];
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const rel = yaml !== null ? REL_MANIFEST_YAML : REL_MANIFEST_JSON;
    throw checkError("GXT_CAGE_CHECK_RULES_INVALID", `${rel} at ${rev.slice(0, 12)} is invalid: ${msg}`);
  }
}

function configAt(root: string, rev: string): Effect.Effect<CageConfig, Refusal, GitService> {
  return Effect.flatMap(committedText(root, rev, CAGE_CONFIG_FILE), (text) =>
    cageSyncStep(() => (text === null ? { present: false, ...EMPTY_CAGE_CONFIG } : parseCageConfigText(text))),
  );
}

/**
 * The cage rules as committed at `rev`: the built-in floor plus that commit's manifest `forbidden_zones`
 * and `.cage.yaml`. The head under review never supplies rules, so it cannot loosen its own check.
 */
export function buildCagePlanAtCommit(root: string, rev: string, opts: CagePlanOptions = {}): Effect.Effect<CagePlan, Refusal, GitService> {
  return Effect.gen(function* () {
    const zones = yield* zonesAt(root, rev);
    const config = yield* configAt(root, rev);
    return yield* assembleCagePlan(root, { zones, config, configCommitted: true }, opts).pipe(
      // eslint-disable-next-line no-restricted-syntax -- refusal-ok: the same refusal, naming the commit the rules came from
      Effect.mapError((err) => (isRefusal(err) ? refusal(err.gxtCode, `${err.message} (at ${rev.slice(0, 12)})`, { hint: err.hint, exitCode: 2 }) : err)),
    );
  });
}

/** Classify every path changed by commits in base..head, or undone by one of its merges, with the rules committed at base. */
export function runCageCheckEffect(opts: CageCheckOptions): Effect.Effect<CageCheckReport, Refusal, GitService> {
  return Effect.gen(function* () {
    const root = yield* repoRoot(opts.cwd ?? process.cwd());
    const base = yield* resolveRef(root, "--base", opts.base);
    const head = yield* resolveRef(root, "--head", opts.head ?? "HEAD");
    const plan = yield* buildCagePlanAtCommit(root, base, { lockDeps: opts.lockDeps, allowOnly: opts.allowOnly, allowNew: opts.allowNew });
    const classify = classifyKnowing(plan, plan.scope?.allowNew ? yield* newToCommit(root, base) : null, { overrides: false });
    const range = [`${base}..${head}`];
    const listed = yield* changedPathsInRangeEffect(root, range);
    const undone = yield* undonePathsEffect(root, base, head);
    if (listed === null || undone === null) return yield* Effect.fail(checkError("GXT_CAGE_CHECK_REF_INVALID", `git log ${base.slice(0, 12)}..${head.slice(0, 12)} failed`));
    const count = yield* cageGit(root, ["rev-list", "--count", ...range]);

    const changes: CageCheckChange[] = [];
    for (const rel of new Set([...listed, ...undone])) {
      const hit = classify(rel);
      if (hit) changes.push({ path: rel, rule: hit.rule, source: hit.source, mode: hit.mode });
    }
    changes.sort((a, b) => a.path.localeCompare(b.path));
    const failed = changes.some((c) => c.mode === "revert");
    return {
      report_schema: CAGE_CHECK_SCHEMA,
      status: failed ? "violations" : "clean",
      exit_code: failed ? 3 : 0,
      root,
      base,
      head,
      rules_ref: base,
      commits: count.ok ? Number.parseInt(count.stdout.trim(), 10) || 0 : 0,
      manifest_zones: plan.manifestZoneCount,
      cage_config: { present: plan.config.present, entries: plan.config.entries },
      dependencies: plan.dependencies,
      ...cageScopeReport(plan.scope),
      changes,
      limits: CAGE_CHECK_LIMITS,
    } satisfies CageCheckReport;
  });
}

/** Human summary for stderr. */
export function formatCageCheckReport(r: CageCheckReport): string[] {
  const short = (sha: string): string => sha.slice(0, 12);
  const row = (c: CageCheckChange): string => `  ${c.path}  ${c.rule} (${c.source})`;
  const failing = r.changes.filter((c) => c.mode === "revert");
  const reported = r.changes.filter((c) => c.mode === "report");
  const frozen = [
    r.dependencies === "revert" ? "; dependencies frozen" : "",
    r.scope ? `; ${cageScopeText(r)}` : "",
  ].join("");
  const lines = [`cage check: ${String(r.commits)} commit(s) in ${short(r.base)}..${short(r.head)}; rules from ${short(r.rules_ref)}${frozen}`];
  if (failing.length > 0) lines.push("cage check: protected paths changed:", ...failing.map(row));
  if (reported.length > 0) lines.push("cage check: reported only (does not fail the check):", ...reported.map(row));
  lines.push(
    failing.length > 0
      ? `cage check: FAIL: ${String(failing.length)} protected path(s) changed (exit 3); review them before merging`
      : "cage check: OK: no protected path changed",
  );
  lines.push("cage check: limits:", ...r.limits.map((l) => `  - ${l}`));
  return lines;
}
