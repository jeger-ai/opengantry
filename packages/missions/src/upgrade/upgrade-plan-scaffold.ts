import { sha256Hex } from "#core/canonical-json.js";
import path from "node:path";
import { Clock, Effect } from "effect";
import { GXT_ERROR } from "#core/error-codes.js";
import { EXIT_CODE } from "#core/exit-codes.js";
import { refusal, type Refusal, type RefusalOf } from "#core/refusal.js";
import { type FsError, FsService, type GitService } from "#git/services.js";
import YAML from "yaml";
import { CLI_NAME } from "#core/constants.js";
import { fromPosix, toPosixRel } from "#core/posix-path.js";
import { allocateMsn } from "../msn-allocate.js";
import { buildMissionYamlScaffold, isValidMsnId } from "../mission/parser.js";
import { listMissionFiles } from "../mission/resolution.js";
import type { PlannedWrite } from "../init/init-plan.js";
import { REL_UPGRADE_TMP, type UpgradePayload } from "./upgrade-plan-types.js";

function semverSlug(version: string): string {
  return version.replace(/[^a-zA-Z0-9._-]+/g, "-");
}

/** The upgrade mission's MSN: `explicit` when valid (else GXT_INVALID_ARGUMENT, exit 2; MSN-0459), that of an earlier plan for the same version, or the next free one. */
export function resolveUpgradeMsn(repoRoot: string, explicit: string | undefined, toVersion: string): Effect.Effect<string, Refusal | FsError, FsService | GitService> {
  const msn = explicit?.trim();
  if (msn) {
    if (!isValidMsnId(msn)) return Effect.fail(refusal(GXT_ERROR.INVALID_ARGUMENT, `${CLI_NAME} upgrade: invalid --msn (expected MSN-NNNN)`, { exitCode: EXIT_CODE.USAGE }));
    return Effect.succeed(msn);
  }
  return Effect.flatMap(listMissionFiles(repoRoot), (files) => {
    const earlier = files.map((f) => path.basename(f)).find((f) => isValidMsnId(f.slice(0, 8)) && f.slice(8) === `.upgrade-v${semverSlug(toVersion)}.yaml`);
    return earlier ? Effect.succeed(earlier.slice(0, 8)) : allocateMsn(repoRoot, { band: "upgrade" });
  });
}

function upgradeTmpAbs(repoRoot: string): string {
  return path.join(repoRoot, fromPosix(REL_UPGRADE_TMP));
}

function stagePathForTarget(repoRoot: string, targetRel: string): string {
  return path.join(upgradeTmpAbs(repoRoot), fromPosix(targetRel));
}

export function writeStagedFiles(repoRoot: string, writes: PlannedWrite[]): Effect.Effect<Record<string, string>, FsError, FsService> {
  return Effect.gen(function* () {
    const fsys = yield* FsService;
    const stagedHashes: Record<string, string> = {};
    yield* fsys.remove(upgradeTmpAbs(repoRoot), { recursive: true });
    for (const w of writes) {
      const rel = toPosixRel(repoRoot, w.absoluteTarget);
      const stageAbs = stagePathForTarget(repoRoot, rel);
      yield* fsys.makeDirectory(path.dirname(stageAbs));
      yield* fsys.writeAtomic(stageAbs, w.body);
      if (w.executable) yield* fsys.chmod(stageAbs, 0o755);
      stagedHashes[rel] = sha256Hex(Buffer.from(w.body, "utf8"));
    }
    return stagedHashes;
  });
}

export function buildUpgradeMissionYaml(opts: {
  msnId: string;
  fromVersion: string;
  toVersion: string;
  payload: UpgradePayload;
}): string {
  const doc: Record<string, unknown> = {
    msn_id: opts.msnId,
    skill_key: "substrate",
    gate_command: "gantry doctor",
    gate_success_substring: null,
    upgrade_payload: opts.payload,
    trace_rows: [],
  };
  return buildMissionYamlScaffold({
    header:
      `# OpenGantry substrate upgrade mission (Planner: review staged diff under ${REL_UPGRADE_TMP}/).\n` +
      `# Upgrade ${opts.fromVersion} → ${opts.toVersion}. Commit this file only; staging dir is gitignored.\n`,
    doc,
  });
}

type InvalidMission = RefusalOf<typeof GXT_ERROR.UPGRADE_INVALID_MISSION>;
/** A mission without a valid upgrade_payload refuses GXT_UPGRADE_INVALID_MISSION (exit 2; MSN-0459). */
const invalidMission = (message: string): Effect.Effect<never, InvalidMission> =>
  Effect.fail(refusal(GXT_ERROR.UPGRADE_INVALID_MISSION, `${CLI_NAME} upgrade: ${message}`, { exitCode: EXIT_CODE.USAGE }));

function payloadFields(p: Record<string, unknown>): Effect.Effect<{ from: string; to: string; hashes: Record<string, unknown>; writes: unknown[] }, InvalidMission> {
  for (const key of ["from_version", "to_version", "staged_hashes", "planned_writes"] as const) {
    if (p[key] === undefined) return invalidMission(`upgrade_payload missing ${key}`);
  }
  if (typeof p.from_version !== "string" || typeof p.to_version !== "string") return invalidMission("upgrade_payload version fields must be strings");
  if (typeof p.staged_hashes !== "object" || p.staged_hashes === null || Array.isArray(p.staged_hashes)) return invalidMission("upgrade_payload.staged_hashes must be an object");
  if (!Array.isArray(p.planned_writes)) return invalidMission("upgrade_payload.planned_writes must be an array");
  return Effect.succeed({ from: p.from_version, to: p.to_version, hashes: p.staged_hashes as Record<string, unknown>, writes: p.planned_writes });
}

export function parseUpgradePayloadFromMissionBody(body: string): Effect.Effect<UpgradePayload, InvalidMission> {
  return Effect.gen(function* () {
    // A body that is not YAML stays the parser's own error (a defect), as it was.
    const data = yield* Effect.sync(() => YAML.parse(body) as Record<string, unknown>);
    const payload = data.upgrade_payload;
    if (typeof payload !== "object" || payload === null) return yield* invalidMission("mission missing upgrade_payload");
    const p = payload as Record<string, unknown>;
    const { from, to, hashes, writes } = yield* payloadFields(p);
    const stagedHashes: Record<string, string> = {};
    for (const [k, v] of Object.entries(hashes)) {
      if (typeof v !== "string") return yield* invalidMission(`staged_hashes.${k} must be a string`);
      stagedHashes[k] = v;
    }
    return {
      from_version: from,
      to_version: to,
      staged_root: REL_UPGRADE_TMP,
      planned_writes: writes.map(String),
      skipped_scaffold_only: Array.isArray(p.skipped_scaffold_only) ? p.skipped_scaffold_only.map(String) : [],
      staged_hashes: stagedHashes,
      created_at: typeof p.created_at === "string" ? p.created_at : new Date(yield* Clock.currentTimeMillis).toISOString(),
    };
  });
}

export { semverSlug };
