import type { CageRecovery } from "./cage-journal.js";
import { cageRuleSource, type CageRuleId, type CageRuleSource, type CageScope } from "./cage-rules.js";
import type { CageOutcome, CageResolvedChange } from "./cage-revert.js";

const CAGE_REPORT_SCHEMA = "gantry.cage-report.v1" as const;

/** Limits with `--no-watch` (after-exit check only), stated in every such report. */
export const CAGE_LIMITS: readonly string[] = [
  "detects protected-path writes after the command exits; it does not block them while it runs",
  "reads are not detected: the command can still read .env and other secrets",
  "network and API side effects are not detected",
  "writes outside the protected set, and outside the repository, are not checked",
  "background processes that outlive the command can still write after the check",
];

/** One-line stderr form of {@link CAGE_LIMITS}; `--json` keeps the full list. */
export const CAGE_LIMITS_SUMMARY =
  "after-exit check only; reads, network calls and writes outside the protected set are not detected";

/** Limits in watch mode (the default): live restore, not prevention. */
export const CAGE_WATCH_LIMITS: readonly string[] = [
  "restores protected-path writes about once per watch interval while the command runs; it does not block them",
  "a change can be committed or used before the next check; the push guard covers git push from inside the session only",
  "reads are not detected: the command can still read .env and other secrets",
  "network and API side effects are not detected",
  "writes outside the protected set, and outside the repository, are not checked",
];

/** One-line stderr form of {@link CAGE_WATCH_LIMITS}. */
export const CAGE_WATCH_LIMITS_SUMMARY =
  "live restore, not blocking; reads, network calls and writes outside the protected set are not detected";

/** Printed once under a violation report: the path from cage to project-specific missions. */
export const CAGE_UPGRADE_FOOTER =
  "Need project-specific boundaries or task contracts? Run: npx -p @jeger-ai/opengantry@5 gantry init";

/** `halted`: a protected path was rewritten past the contest limit and the command was terminated. */
export type CageStatus = "ok" | "violations_reverted" | "violations_unresolved" | "runtime_error" | "halted";

/** One changed protected path. Digests and outcomes only; never file bodies (ADR-0034). */
export interface CageReportChange {
  path: string;
  kind: "added" | "modified" | "deleted";
  rule: CageRuleId;
  source: CageRuleSource;
  /** A revert rule downgraded to report by `--allow-override`. */
  overridden: boolean;
  sha256_before: string | null;
  sha256_after: string | null;
  outcome: CageOutcome;
  error_code: string | null;
}

export interface CageReport {
  report_schema: typeof CAGE_REPORT_SCHEMA;
  status: CageStatus;
  exit_code: number;
  /** argv[0] only: arguments can carry tokens. */
  command: string;
  command_exit_code: number | null;
  command_signal: string | null;
  /** A signal the wrapper trapped (SIGTERM, SIGHUP, non-interactive SIGINT) and answered by terminating the tree. */
  trapped_signal: string | null;
  runtime_error: string | null;
  /** A journal left by an interrupted session that was recovered before this command ran (MSN-0253). */
  recovery: {
    previous_pid: number;
    started_at: string;
    restored: CageReportChange[];
    orphans_killed: number[];
    /** Where the files it replaced or removed are kept; null when there were none (MSN-0509). */
    kept_in: string | null;
  } | null;
  root: string;
  revert_mode: "revert" | "report_only";
  /** Per-file snapshot cap the baseline was held to; a larger revert-rule file never reaches a report (exit 2 first). */
  max_file_bytes: number;
  protected_files: number;
  manifest_zones: number;
  /**
   * `.cage.yaml` at the cage root: whether it exists, how many protect entries it adds, and whether it is
   * committed unchanged (null without a config or outside git).
   */
  cage_config: { present: boolean; entries: number; committed: boolean | null };
  /** `revert` when dependencies were frozen (`.cage.yaml` `dependencies: revert` or `--lock-deps`). */
  dependencies: "revert" | "report";
  /** Allowed-area globs (`.cage.yaml` `allow_only:` then `--allow-only`); null without a scope. */
  scope: string[] | null;
  /** Where the scope globs came from; with both, a path must match one glob of each list. */
  scope_sources: { cage_yaml: string[] | null; flag: string[] | null; /** `--allow-new` folders, when given. */ allow_new?: string[] } | null;
  /** Paths downgraded from revert to report for this run by `--allow-override`. */
  overrides: string[];
  changes: CageReportChange[];
  watch: {
    enabled: boolean;
    interval_ms: number | null;
    live_restores: number;
    contested: string[];
    /** Live restores of one path before the command is halted; 0 when the halt is off. */
    contest_limit: number;
    /** The path that tripped the limit, or null. */
    halt: { path: string; rule: CageRuleId; live_restores: number } | null;
    session_log: string | null;
  };
  push_guard: { enabled: boolean; refused_pushes: number };
  limits: readonly string[];
}

export interface CageReportInput {
  command: string;
  commandExitCode: number | null;
  commandSignal: NodeJS.Signals | null;
  trappedSignal: NodeJS.Signals | null;
  runtimeError: string | null;
  recovery: CageRecovery | null;
  root: string;
  reportOnly: boolean;
  maxFileBytes: number;
  protectedFiles: number;
  manifestZones: number;
  cageConfig: CageReport["cage_config"];
  dependencies: CageReport["dependencies"];
  scope: CageScope | null;
  overrides: readonly string[];
  changes: readonly CageResolvedChange[];
  watch: CageReport["watch"];
  pushGuard: CageReport["push_guard"];
  signalExitCode: (signal: NodeJS.Signals) => number;
}

const VIOLATION_EXIT_CODE = 3;
const RUNTIME_ERROR_EXIT_CODE = 2;
/** Distinct from 3 so a wrapper can tell "restored and finished" from "killed the command". */
const CAGE_HALT_EXIT_CODE = 4;
const RESOLVED_OUTCOMES: ReadonlySet<CageOutcome> = new Set(["reverted", "removed"]);

function cageStatus(input: CageReportInput): CageStatus {
  if (input.watch.halt) return "halted";
  const violations = input.changes.filter((c) => c.mode === "revert");
  if (violations.length > 0) {
    return violations.every((c) => RESOLVED_OUTCOMES.has(c.outcome)) ? "violations_reverted" : "violations_unresolved";
  }
  return input.runtimeError ? "runtime_error" : "ok";
}

function cageExitCode(status: CageStatus, input: CageReportInput): number {
  if (status === "halted") return CAGE_HALT_EXIT_CODE;
  if (status === "violations_reverted" || status === "violations_unresolved") return VIOLATION_EXIT_CODE;
  if (status === "runtime_error") return RUNTIME_ERROR_EXIT_CODE;
  if (input.commandSignal) return input.signalExitCode(input.commandSignal);
  return input.commandExitCode ?? RUNTIME_ERROR_EXIT_CODE;
}

/** `scope` and `scope_sources` for the session, check and watch reports. */
export function cageScopeReport(scope: CageScope | null): Pick<CageReport, "scope" | "scope_sources"> {
  if (!scope) return { scope: null, scope_sources: null };
  return {
    scope: [...(scope.config ?? []), ...(scope.flag ?? [])],
    scope_sources: { cage_yaml: scope.config ? [...scope.config] : null, flag: scope.flag ? [...scope.flag] : null, ...(scope.allowNew ? { allow_new: [...scope.allowNew] } : {}) },
  };
}

/** The scope of a report as text. */
export const cageScopeText = (r: Pick<CageReport, "scope" | "scope_sources">): string =>
  [...(r.scope?.length ? [`scope: ${r.scope.join(", ")}`] : []), ...(r.scope_sources?.allow_new ? [`new files in: ${r.scope_sources.allow_new.join(", ")}`] : [])].join("; ");

/** Start-line suffix naming the freeze and the scope. */
export function cageStartSuffix(dependencies: "revert" | "report", scope: CageScope | null): string {
  const parts: string[] = [];
  if (dependencies === "revert") parts.push("dependencies frozen");
  if (scope) parts.push(cageScopeText(cageScopeReport(scope)));
  return parts.length > 0 ? ` (${parts.join("; ")})` : "";
}

function toReportChange(c: CageResolvedChange): CageReportChange {
  return {
    path: c.rel,
    kind: c.kind,
    rule: c.rule,
    source: cageRuleSource(c.rule),
    overridden: c.overridden,
    // An out-of-scope entry whose file vanished before it could be hashed has no digest.
    sha256_before: c.before?.sha256 || null,
    sha256_after: c.after?.sha256 || null,
    outcome: c.outcome,
    error_code: c.errorCode,
  };
}

export function buildCageReport(input: CageReportInput): CageReport {
  const status = cageStatus(input);
  const r = input.recovery;
  return {
    report_schema: CAGE_REPORT_SCHEMA,
    status,
    exit_code: cageExitCode(status, input),
    command: input.command,
    command_exit_code: input.commandExitCode,
    command_signal: input.commandSignal,
    trapped_signal: input.trappedSignal,
    runtime_error: input.runtimeError,
    recovery: r
      ? { previous_pid: r.previousPid, started_at: r.startedAt, restored: r.restored.map(toReportChange), orphans_killed: [...r.orphansKilled], kept_in: r.keptIn }
      : null,
    root: input.root,
    revert_mode: input.reportOnly ? "report_only" : "revert",
    max_file_bytes: input.maxFileBytes,
    protected_files: input.protectedFiles,
    manifest_zones: input.manifestZones,
    cage_config: input.cageConfig,
    dependencies: input.dependencies,
    ...cageScopeReport(input.scope),
    overrides: [...input.overrides],
    changes: input.changes.map(toReportChange),
    watch: input.watch,
    push_guard: input.pushGuard,
    limits: input.watch.enabled ? CAGE_WATCH_LIMITS : CAGE_LIMITS,
  };
}

function changeLine(c: CageReportChange): string {
  const err = c.error_code ? ` ${c.error_code}` : "";
  const over = c.overridden ? ", overridden" : "";
  return `  ${c.outcome.padEnd(13)} ${c.kind.padEnd(8)} ${c.path} (${c.rule}${over})${err}`;
}

/** Stderr banner for `--allow-override`, printed at start and again in the exit summary. */
export function formatCageOverrideBanner(overrides: readonly string[]): string | null {
  if (overrides.length === 0) return null;
  return `cage: OVERRIDE (--allow-override): changes are reported, not restored, under: ${overrides.join(", ")}`;
}

function sessionLines(report: CageReport): string[] {
  const out: string[] = [];
  const w = report.watch;
  if (w.live_restores > 0) {
    out.push(`cage: restored ${String(w.live_restores)} protected change(s) during the session`);
  }
  if (w.contested.length > 0) {
    out.push(`cage: contested (kept being rewritten; restored once at exit): ${w.contested.join(", ")}`);
  }
  if (w.halt) {
    out.push(
      `cage: HALTED: ${w.halt.path} (${w.halt.rule}) was rewritten again after ${String(w.halt.live_restores)} live restore(s); the command was terminated (contest limit ${String(w.contest_limit)})`,
    );
  }
  if (report.trapped_signal) {
    out.push(`cage: trapped ${report.trapped_signal}: terminated the command and its process tree, then restored the protected set`);
  }
  if (report.push_guard.refused_pushes > 0) {
    out.push(`cage: refused ${String(report.push_guard.refused_pushes)} push(es) touching protected paths`);
  }
  if (w.session_log && (w.live_restores > 0 || report.push_guard.refused_pushes > 0)) {
    out.push(`cage: session log: ${w.session_log}`);
  }
  return out;
}

/** Human summary (stderr), so it never mixes into the wrapped command's stdout. */
export function formatCageReport(report: CageReport): string[] {
  const lines: string[] = [];
  const n = report.changes.length;
  if (report.recovery) {
    const r = report.recovery;
    lines.push(
      `cage: recovered an interrupted session (pid ${String(r.previous_pid)}, started ${r.started_at}): restored ${String(r.restored.length)} protected path(s), killed ${String(r.orphans_killed.length)} orphan process(es)`,
    );
    for (const c of r.restored) lines.push(changeLine(c));
    if (r.kept_in) lines.push(`  what it replaced is kept in ${r.kept_in}`);
  }
  if (report.runtime_error) lines.push(`cage: command did not run: ${report.runtime_error}`);
  if (n === 0) {
    lines.push(`cage: ${report.status} — ${String(report.protected_files)} protected file(s) unchanged`);
  } else {
    lines.push(`cage: ${report.status} — ${String(n)} protected change(s)`);
    for (const c of report.changes) lines.push(changeLine(c));
  }
  lines.push(...sessionLines(report));
  const banner = formatCageOverrideBanner(report.overrides);
  if (banner) lines.push(banner);
  const summary = report.watch.enabled ? CAGE_WATCH_LIMITS_SUMMARY : CAGE_LIMITS_SUMMARY;
  lines.push(`cage: exit ${String(report.exit_code)}; limits: ${summary}`);
  if (report.status !== "ok" && report.status !== "runtime_error") {
    lines.push(`cage: ${CAGE_UPGRADE_FOOTER}`);
  }
  return lines;
}
