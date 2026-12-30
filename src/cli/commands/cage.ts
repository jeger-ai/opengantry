import os from "node:os";
import path from "node:path";
import { Effect } from "effect";
import { nowIso } from "#core/clock.js";
import { EXIT_CODE } from "#core/exit-codes.js";
import { CagePlatformLive } from "#git/platform.js";
import { FsService } from "#git/services.js";
import { logError, readStdinIfEmpty, setExitCode } from "../output/cli-io.js";
import { type CommandEffect, emitCliJson, runCommandEffect } from "../output/command-boundary.js";
import { CAGE_SESSION_LOG_ENV, findPushViolationsEffect } from "#cage/cage-push-guard.js";
import { cageStartSuffix, formatCageOverrideBanner, formatCageReport } from "#cage/cage-report.js";
import { buildCagePlanEffect, cageSyncStep, parseSerializedCagePlan } from "#cage/cage-rules.js";
import { resolveCageRoot, runCageEffect } from "#cage/cage-run.js";
import { CAGE_SUGGESTED_FILE, assertOutsideCageSession, cageAgentPolicyEffect, formatCageSuggestionsYaml, suggestCageRulesEffect, writeCageSetupFile } from "#cage/cage-suggest.js";
import { CAGE_CONFIG_FILE } from "#cage/cage-config.js";
import { parseVerifyContract } from "#verify/contract.js";
import { formatCageCheckReport, runCageCheckEffect } from "#cage/cage-check.js";
import { formatCageWatchReport, runCageWatchEffect } from "#cage/cage-watch-run.js";
import { keptNotice } from "#cage/cage-journal.js";
import { readGuard } from "#cage/read-guard.js";

export interface CageCliOptions {
  command: string[];
  json?: boolean;
  reportOnly?: boolean;
  maxFileBytes?: string;
  /** False for `--no-watch`. */
  watch?: boolean;
  watchIntervalMs?: string;
  allowOverride?: string[];
  contestLimit?: string;
  lockDeps?: boolean;
  allowOnly?: string[];
  allowNew?: string[];
  /** Hands the signals over in the moment the session has its own traps. */
  onTrapped?: () => void;
}

const usageError = (message: string): CommandEffect =>
  Effect.sync(() => {
    logError(message);
    setExitCode(EXIT_CODE.USAGE);
  });

function parseNonNegativeInt(raw: string | undefined): { ok: true; value: number | undefined } | { ok: false } {
  if (raw === undefined) return { ok: true, value: undefined };
  const t = raw.trim();
  if (!/^\d+$/.test(t)) return { ok: false };
  return { ok: true, value: Number.parseInt(t, 10) };
}

export function runCageCommand(options: CageCliOptions): CommandEffect {
  const command = options.command[0] === "--" ? options.command.slice(1) : options.command;
  if (command.length === 0) {
    return usageError("cage: missing command. Use: gantry cage -- <command...>");
  }
  const max = parseNonNegativeInt(options.maxFileBytes);
  const interval = parseNonNegativeInt(options.watchIntervalMs);
  const contest = parseNonNegativeInt(options.contestLimit);
  if (!max.ok || !interval.ok || interval.value === 0 || !contest.ok) {
    return usageError("cage: --max-file-bytes and --contest-limit must be non-negative integers and --watch-interval-ms a positive integer");
  }

  return runCommandEffect(
    { json: options.json },
    Effect.gen(function* () {
      const report = yield* Effect.provide(runCageEffect({
        command,
        reportOnly: options.reportOnly,
        maxFileBytes: max.value,
        watch: options.watch !== false,
        watchIntervalMs: interval.value,
        allowOverride: options.allowOverride,
        contestLimit: contest.value,
        lockDeps: options.lockDeps,
        allowOnly: options.allowOnly,
        allowNew: options.allowNew,
        onTrapped: options.onTrapped,
        // The only lines printed before the command starts; nothing is written while it runs except a bell.
        onStart: ({ sessionLog, protectedFiles, watch, overrides, configCommitted, dependencies, scope }) => {
          const mode = watch ? "watching" : "checking at exit";
          const frozen = cageStartSuffix(dependencies, scope);
          const logPart = sessionLog ? `; live events: ${sessionLog}` : "";
          console.error(`cage: ${mode} ${String(protectedFiles)} protected file(s)${frozen}${logPart}`);
          if (configCommitted === false) {
            console.error(`cage: warning: ${CAGE_CONFIG_FILE} is untracked or has uncommitted changes; review and commit it`);
          }
          const banner = formatCageOverrideBanner(overrides);
          if (banner) console.error(banner);
        },
      }), CagePlatformLive);
      if (options.json) emitCliJson(report);
      else for (const line of formatCageReport(report)) console.error(line);
      if (report.exit_code !== 0) setExitCode(report.exit_code);
    }),
  );
}

/** `gantry cage-guard pre-push --root <dir> [--plan <file>]`: called by the cage session pre-push hook. */
export function runCageGuardPrePush(options: { root: string; plan?: string }): CommandEffect {
  return runCommandEffect(
    {},
    Effect.gen(function* () {
      const fs = yield* FsService;
      const stdin = yield* Effect.promise(() => readStdinIfEmpty(""));
      // The session plan (with its overrides) when the hook passes one; a fresh plan otherwise.
      const plan = options.plan ? parseSerializedCagePlan(yield* fs.readText(options.plan)) : yield* buildCagePlanEffect(options.root);
      const violations = yield* findPushViolationsEffect(plan, stdin);
      if (violations.length === 0) return;
      const list = violations.map((v) => `${v.path} (${v.rule})`).join(", ");
      console.error(`gantry cage: push refused: outgoing commits change protected paths: ${list}`);
      console.error("gantry cage: revert those commits, or push outside the cage session.");
      setExitCode(EXIT_CODE.FAILURE);
      const logPath = process.env[CAGE_SESSION_LOG_ENV];
      if (!logPath || (yield* fs.stat(logPath, { follow: true })) === null) return;
      const event = Buffer.from(`${JSON.stringify({ at: yield* nowIso, event: "push_refused", paths: violations })}\n`);
      yield* Effect.scoped(Effect.flatMap(fs.openAppendScoped(logPath), (log) => log.write(event, 0)));
    }),
  );
}

/** `gantry cage suggest`: propose `.cage.yaml` entries; prints them, or writes `.cage.yaml.suggested`. */
export function runCageSuggestCommand(options: { write?: boolean; force?: boolean; json?: boolean }): CommandEffect {
  return runCommandEffect(
    { json: options.json },
    Effect.gen(function* () {
      yield* cageSyncStep(() => assertOutsideCageSession());
      const root = yield* resolveCageRoot(process.cwd());
      const result = yield* suggestCageRulesEffect(root);
      const yaml = formatCageSuggestionsYaml(result, (yield* (yield* FsService).stat(path.join(root, CAGE_CONFIG_FILE), { follow: true })) !== null);
      const n = result.suggestions.length;
      let written: string | null = null;
      if (options.write && n > 0) written = yield* cageSyncStep(() => writeCageSetupFile(path.join(root, CAGE_SUGGESTED_FILE), yaml, options.force === true, "suggest"));
      if (options.json) emitCliJson({ ...result, written: written ? path.basename(written) : null });
      else if (!options.write) process.stdout.write(yaml);
      const covered = `${String(result.already_covered)} already protected`;
      if (written) console.error(`cage suggest: wrote ${path.basename(written)} (${String(n)} entr${n === 1 ? "y" : "ies"}; ${covered}); review it, then move what you keep into ${CAGE_CONFIG_FILE}`);
      else console.error(`cage suggest: ${String(n)} new suggestion(s); ${covered}`);
    }),
  );
}

/** `gantry cage policy --agent claude-code`: the agent's sandbox settings from the law (ADR-0060); prints them, or writes `--out`. */
export function runCagePolicyCommand(options: { agent?: string; contract?: string; out?: string; force?: boolean; json?: boolean; strictNetwork?: boolean }): CommandEffect {
  return runCommandEffect(
    { json: options.json, exitCode: EXIT_CODE.USAGE },
    Effect.gen(function* () {
      yield* cageSyncStep(() => assertOutsideCageSession(process.env, "policy"));
      const forbidden = options.contract ? (yield* parseVerifyContract(yield* (yield* FsService).readText(options.contract), options.contract)).forbiddenPaths : [];
      const root = yield* resolveCageRoot(process.cwd());
      const fragment = yield* cageAgentPolicyEffect(root, options.agent, forbidden, process.env, { strictNetwork: options.strictNetwork === true });
      const { out } = options;
      if (out) yield* cageSyncStep(() => writeCageSetupFile(out, fragment, options.force === true, "policy"));
      if (options.json) emitCliJson({ agent: options.agent, written: options.out ?? null, settings: JSON.parse(fragment) as unknown });
      else if (!options.out) process.stdout.write(fragment);
      console.error(`cage policy: ${options.out ? `wrote ${options.out}; ` : ""}review it, then merge it into .claude/settings.json or settings.local.json`);
      if (options.strictNetwork) console.error("cage policy: Claude Code reads sandbox.network.strictAllowlist only from ~/.claude/settings.json, managed settings or --settings; in a repository's .claude/settings*.json it has no effect");
    }),
  );
}

export interface CageCheckCliOptions {
  base: string;
  head?: string;
  json?: boolean;
  lockDeps?: boolean;
  allowOnly?: string[];
  allowNew?: string[];
}

/** `gantry cage check --base <ref>`: exit 3 when commits in base..head change paths a revert rule protects. */
export function runCageCheckCommand(options: CageCheckCliOptions): CommandEffect {
  return runCommandEffect(
    { json: options.json },
    Effect.gen(function* () {
      const report = yield* runCageCheckEffect({
        base: options.base,
        head: options.head,
        lockDeps: options.lockDeps,
        allowOnly: options.allowOnly,
        allowNew: options.allowNew,
      });
      if (options.json) emitCliJson(report);
      else for (const line of formatCageCheckReport(report)) console.error(line);
      if (report.exit_code !== 0) setExitCode(report.exit_code);
    }),
  );
}

export interface CageWatchCliOptions {
  decisionTimeout?: string;
  watchIntervalMs?: string;
  maxFileBytes?: string;
  /** False for `--no-notify`. */
  notify?: boolean;
  json?: boolean;
  lockDeps?: boolean;
  allowOnly?: string[];
  allowNew?: string[];
  /** Hands the signals over in the moment the watch has its own handlers. */
  onTrapped?: () => void;
}

/** `gantry cage watch`: accept or reject every protected change in this terminal until Ctrl-C. */
export function runCageWatchCommand(options: CageWatchCliOptions): CommandEffect {
  const timeout = parseNonNegativeInt(options.decisionTimeout);
  const interval = parseNonNegativeInt(options.watchIntervalMs);
  const max = parseNonNegativeInt(options.maxFileBytes);
  if (!timeout.ok || timeout.value === 0 || !interval.ok || interval.value === 0 || !max.ok) {
    return usageError("cage watch: --decision-timeout and --watch-interval-ms must be positive integers and --max-file-bytes a non-negative integer");
  }
  return runCommandEffect(
    { json: options.json },
    Effect.gen(function* () {
      const report = yield* Effect.provide(runCageWatchEffect({
        decisionTimeoutS: timeout.value,
        watchIntervalMs: interval.value,
        maxFileBytes: max.value,
        notify: options.notify !== false,
        lockDeps: options.lockDeps,
        allowOnly: options.allowOnly,
        allowNew: options.allowNew,
        onTrapped: options.onTrapped,
        onRecovery: (r) =>
          console.error(`cage watch: recovered an interrupted session (pid ${String(r.previousPid)}): restored ${String(r.restored.length)} protected path(s)${keptNotice(r)}`),
      }), CagePlatformLive);
      if (options.json) emitCliJson(report);
      else for (const line of formatCageWatchReport(report)) console.error(line);
      if (report.exit_code !== 0) setExitCode(report.exit_code);
    }),
  );
}

/** `gantry-cage read-guard`: one agent hook call on stdin, the agent's decision on stdout (ADR-0056). */
export function runReadGuardCommand(): CommandEffect {
  return runCommandEffect(
    {},
    Effect.map(Effect.promise(() => (process.stdin.isTTY ? Promise.resolve("") : readStdinIfEmpty(""))), (text) => {
      const outcome = readGuard(text, { home: os.homedir(), cwd: process.cwd() });
      process.stdout.write(outcome.stdout);
      process.stderr.write(outcome.stderr);
      process.exitCode = outcome.exitCode;
    }),
  );
}
