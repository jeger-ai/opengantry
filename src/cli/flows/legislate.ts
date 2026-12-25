import { Effect } from "effect";
import { type FsError, FsService, type GitService } from "#git/services.js";
import path from "node:path";
import { CLI_NAME } from "#core/constants.js";
import { buildMissionYamlScaffold, extractMsnIdFromMissionPath, isValidMsnId, parseMissionBody } from "#missions/mission/parser.js";
import { listMissionFiles } from "#missions/mission/resolution.js";
import { formatRepoRelative, toPosixRel } from "#core/posix-path.js";
import { logError, logInfo, logWarn } from "../output/cli-io.js";
import { triageIntent, isTriageEscalated } from "#missions/triage-logic.js";
import { manifestHasSkill } from "#missions/skill-key.js";
import { DEFAULT_GATE_ADAPTER, type GateAdapterId } from "#core/gate-adapter.js";
import { type Manifest } from "#core/manifest.js";
import { type MissionContract } from "#core/contract-types.js";
import { type TriageResult } from "#core/mission-types.js";
import { contractSha256, normalizeContract } from "#missions/contract/contract-hash.js";
import { loadPolicyBundleQuiet, resolveEffectiveScope } from "#missions/contract/effective-scope.js";
import { isRefusal, type Refusal } from "#core/refusal.js";
import { errorMessage } from "#core/user-error.js";
import { loadWorkspaceEffect } from "#missions/workspace.js";
import { exists } from "#missions/git-io.js";
import type { NotARepository } from "#git/services.js";
import { reportedBy } from "../output/command-boundary.js";
import { writeTextInPlace } from "../output/files.js";
import { findForbiddenZoneHits } from "#missions/legislate/legislate-forbidden-zone.js";
import { warnLegislatePolicyFloor } from "./legislate-policy-warn.js";
import { typedAdapterCommandError } from "#missions/mission/adapter-command-guard.js";
import type { InterrogationRow } from "#core/interrogation.js";
import { runInterrogate } from "#missions/interrogate/run.js";
import { resolveLegislateGateOptions } from "#missions/legislate/legislate-gate-options.js";

export type LegislateInterrogation =
  | { source: "draft_token"; rows: InterrogationRow[]; sha256: string }
  | { source: "operator_file"; rows: InterrogationRow[] };

export interface LegislateOptions {
  intent: string;
  msn?: string;
  skillKey?: string;
  out?: string;
  allowDuplicate?: boolean;
  gateCommand?: string;
  gateSuccessSubstring?: string;
  /** Explicit gate output parser (ADR-0041); omitted/generic is not written. */
  gateAdapter?: GateAdapterId;
  paths?: string[];
  interrogation?: LegislateInterrogation;
  /** When true, skip stdout info messages (MCP / structured JSON callers). */
  silent?: boolean;
  /** Planner-sealed cage; written as `contract` + `contract_sha256`. */
  contract?: MissionContract | null;
}

export type ResolveSkillKeyResult =
  | { ok: true; skillKey: string; triage: TriageResult }
  | { ok: false; triage: TriageResult; reason: string; kind: "unknown_skill" | "escalated" };

export function resolveSkillKeyForLegislation(opts: {
  root: string;
  manifest: Manifest;
  intent: string;
  skillKey?: string;
}): Effect.Effect<ResolveSkillKeyResult, Effect.Error<ReturnType<typeof triageIntent>>, Effect.Services<ReturnType<typeof triageIntent>>> {
  const explicit = opts.skillKey?.trim();
  return Effect.map(triageIntent(opts.root, opts.intent, opts.manifest), (triage): ResolveSkillKeyResult => {
    if (explicit && !manifestHasSkill(opts.manifest, explicit)) {
      return { ok: false, triage, reason: `unknown skill_key "${explicit}" (manifest skills: ${Object.keys(opts.manifest.skills).join(", ")})`, kind: "unknown_skill" };
    }
    if (explicit) return { ok: true, skillKey: explicit, triage };
    if (isTriageEscalated(triage)) {
      return { ok: false, triage, reason: `triage escalation — ${triage.reason}. Pass --skill-key <manifest skill> after Planner assigns scope.`, kind: "escalated" };
    }
    return { ok: true, skillKey: triage.skill_key, triage };
  });
}

export type LegislateResult =
  | { ok: true; missionAbs: string; missionRel: string }
  | { ok: false; exitCode: 2 };

function intentSlug(intent: string, maxLen: number): string {
  const s = intent
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, maxLen);
  return s || "mission";
}

function buildYamlMissionBody(opts: {
  msn_id: string;
  skill_key: string;
  intent: string;
  gate_command: string;
  gate_success_substring: string | null;
  gate_adapter?: GateAdapterId;
  interrogation?: InterrogationRow[];
  interrogation_sha256?: string;
  declared_paths?: string[];
  contract?: MissionContract | null;
}): string {
  const doc: Record<string, unknown> = {
    msn_id: opts.msn_id,
    skill_key: opts.skill_key,
    gate_command: opts.gate_command,
    trace_rows: [], // judged by its run record (RULES §3)
  };
  if (opts.gate_success_substring !== null) {
    doc.gate_success_substring = opts.gate_success_substring;
  }
  if (opts.gate_adapter !== undefined && opts.gate_adapter !== DEFAULT_GATE_ADAPTER) {
    doc.gate_adapter = opts.gate_adapter;
  }
  if (opts.interrogation && opts.interrogation.length > 0) {
    doc.interrogation = opts.interrogation;
    if (opts.interrogation_sha256) {
      doc.interrogation_sha256 = opts.interrogation_sha256;
    }
    if (opts.declared_paths && opts.declared_paths.length > 0) {
      doc.declared_paths = opts.declared_paths;
    }
  }
  if (opts.contract) {
    const contract = normalizeContract(opts.contract);
    doc.contract = contract;
    doc.contract_sha256 = contractSha256(contract);
  }
  return buildMissionYamlScaffold({
    header:
      `# OpenGantry mission scaffold (Planner: review gate and scope, then commit).\n` +
      `# Legislated intent: ${opts.intent.trim().replace(/\n/g, " ")}\n`,
    doc,
  });
}

type InterrogationForLegislate = { ok: true; rows: InterrogationRow[]; declaredPaths: string[]; interrogationSha256?: string } | { ok: false };

function resolveInterrogationForLegislate(
  root: string,
  manifest: Manifest,
  options: LegislateOptions,
  skillKey: string,
  gateCommand: string,
  gateSuccessSubstring: string | null,
): Effect.Effect<InterrogationForLegislate, FsError | Refusal, FsService> {
  return Effect.gen(function* () {
    const scope = yield* reportedBy(
      Effect.flatMap(loadPolicyBundleQuiet(root), (policy) => resolveEffectiveScope({ manifest, skillKey, contract: options.contract ?? null, policy })),
      (e) => logError(isRefusal(e) ? e.message : errorMessage(e)),
    );
    if (scope === null) return { ok: false };
    const interrogation = yield* runInterrogate({
      root,
      manifest,
      intent: options.intent,
      skillKey,
      gateCommand,
      gateSuccessSubstring,
      paths: options.paths ?? [],
      interrogation: options.interrogation?.rows ?? [],
      tmvcRoots: scope.tmvcRoots,
    });

    if (interrogation.status === "halt") {
      const { finding_id, kind, question, hypothesis, risk_tier } = interrogation.next_question;
      const row = { finding_id, kind, question, hypothesis, operator_answer: "PENDING_OPERATOR_RESPONSE", ...(risk_tier === "Tier-3" ? { adr_refs: ["ADR-NNNN"] } : {}) };
      logError(`legislate: interrogation required (finding ${finding_id}): ${question}\nReplace PENDING_OPERATOR_RESPONSE by your answer${"adr_refs" in row ? " and ADR-NNNN by the decision record it rests on" : ""} in a JSON file and pass --interrogation-file <file>:\n${JSON.stringify([...(options.interrogation?.rows ?? []).filter((r) => r.finding_id !== finding_id), row], null, 2)}`);
      return { ok: false };
    }
    if (options.interrogation?.source === "draft_token" && options.interrogation.sha256 !== interrogation.interrogation_sha256) {
      logError("legislate: interrogation_sha256 mismatch vs draft token payload");
      return { ok: false };
    }
    return {
      ok: true,
      rows: interrogation.interrogation,
      declaredPaths: interrogation.declared_paths,
      ...(interrogation.interrogation.length > 0 ? { interrogationSha256: interrogation.interrogation_sha256 } : {}),
    };
  });
}

function resolveLegislateOutputPath(root: string, options: LegislateOptions, msnId: string): Effect.Effect<string | null, FsError, FsService> {
  const slug = intentSlug(options.intent, 48);
  const outRel = options.out?.trim() || `.gitagent/missions/${msnId}.${slug}.yaml`;
  const absolute = path.isAbsolute(outRel) ? path.resolve(outRel) : path.join(root, outRel.replace(/\\/g, path.sep));
  const refused = (message: string) => Effect.sync(() => (logError(message), null));

  const normRel = toPosixRel(root, path.resolve(absolute));
  if (!normRel || normRel.startsWith("..")) return refused(`legislate: output path outside repository (${absolute})`);
  if (!normRel.startsWith(".gitagent/missions/")) {
    return refused(`legislate: mission path must stay under .gitagent/missions/ for gantry verify (got ${normRel})`);
  }
  return Effect.flatMap(exists(absolute), (there) => (there ? refused(`legislate: output already exists ${absolute}; to legislate this mission again, remove the file first: the Planner commits the new one`) : Effect.succeed(absolute)));
}

function findDuplicateMsnMissionPaths(root: string, msnId: string): Effect.Effect<string[], FsError, FsService> {
  return Effect.gen(function* () {
    const dupes: string[] = [];
    for (const abs of yield* listMissionFiles(root)) {
      if ((yield* extractMsnIdFromMissionPath(abs)) === msnId) dupes.push(formatRepoRelative(root, abs));
    }
    return dupes;
  });
}

function assertLegislateDuplicatePolicy(
  options: LegislateOptions,
  msnId: string,
  existingMissionDupes: string[],
): boolean {
  if (existingMissionDupes.length === 0) return true;
  if (options.allowDuplicate === true) {
    logWarn(
      `legislate: allowing duplicate msn ${msnId} for migration flow; existing mission file(s): ${existingMissionDupes.join(", ")}`,
    );
    return true;
  }
  logError(
    `legislate: duplicate msn ${msnId} already appears in ${existingMissionDupes.length} mission file(s): ${existingMissionDupes.join(", ")}. Re-run with --allow-duplicate only for intentional branch migrations.`,
  );
  return false;
}

function resolveLegislateGateOptionsFromLegislate(options: LegislateOptions) {
  return resolveLegislateGateOptions({
    gateCommand: options.gateCommand,
    gateSuccessSubstring: options.gateSuccessSubstring,
    adapter: options.gateAdapter,
  });
}

export type LegislateFailure = NotARepository | FsError | Refusal;

export function runLegislate(options: LegislateOptions): Effect.Effect<LegislateResult, LegislateFailure, GitService | FsService> {
  const refused = { ok: false, exitCode: 2 } as const;
  return Effect.gen(function* () {
    const { root, manifest } = yield* loadWorkspaceEffect();
    const msnId = (options.msn ?? "").trim();
    if (!isValidMsnId(msnId)) {
      logError('legislate: --msn must match "MSN-0007" exactly');
      return refused;
    }

    const resolved = yield* resolveSkillKeyForLegislation({ root, manifest, intent: options.intent, skillKey: options.skillKey });
    if (!resolved.ok) {
      logError(`legislate: ${resolved.reason}`);
      return refused;
    }
    const skill_key = resolved.skillKey;

    for (const zone of findForbiddenZoneHits(manifest, skill_key, options.intent)) {
      logWarn(`legislate: intent may touch forbidden zone ${zone} for skill ${skill_key} — narrow TMVC in mission or confirm Planner override`);
    }
    yield* warnLegislatePolicyFloor(root);

    const absolute = yield* resolveLegislateOutputPath(root, options, msnId);
    if (!absolute) return refused;
    if (!assertLegislateDuplicatePolicy(options, msnId, yield* findDuplicateMsnMissionPaths(root, msnId))) return refused;

    const gate = resolveLegislateGateOptionsFromLegislate(options);
    const compound = typedAdapterCommandError(gate.adapter, gate.command);
    if (compound) {
      logError(compound);
      return refused;
    }
    const src = yield* resolveInterrogationForLegislate(root, manifest, options, skill_key, gate.command, gate.successSubstring);
    if (!src.ok) return refused;

    const body = buildYamlMissionBody({
      msn_id: msnId,
      skill_key,
      intent: options.intent,
      gate_command: gate.command,
      gate_success_substring: gate.successSubstring,
      gate_adapter: gate.adapter,
      contract: options.contract ?? null,
      ...(src.rows.length > 0 ? { interrogation: src.rows, interrogation_sha256: src.interrogationSha256, declared_paths: src.declaredPaths } : {}),
    });

    yield* parseMissionBody(root, absolute, body); // a mission that every later command would refuse is not written
    yield* (yield* FsService).makeDirectory(path.dirname(absolute));
    yield* writeTextInPlace(absolute, body);
    const missionRel = formatRepoRelative(root, absolute);
    if (!options.silent) {
      logInfo(`${CLI_NAME} legislate: wrote ${missionRel}`);
      logInfo(`Planner: git commit modifying this mission with subject starting [${msnId}] from an allowlisted Planner email (gantry planner show).`);
    }
    return { ok: true, missionAbs: absolute, missionRel };
  });
}
