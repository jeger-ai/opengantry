import path from "node:path";
import { Effect } from "effect";
import { GXT_ERROR } from "#core/error-codes.js";
import { EXIT_CODE } from "#core/exit-codes.js";
import { refusal, type Refusal } from "#core/refusal.js";
import type { FsError, FsService } from "#git/services.js";
import { exists } from "./git-io.js";
import { toPosixRel } from "#core/posix-path.js";
import { CLI_NAME } from "#core/constants.js";
import type { EffectiveScope } from "#core/contract-types.js";
import { loadPolicyBundleQuiet, resolveEffectiveScope } from "./contract/effective-scope.js";
import { agentErrorAbsolutePath } from "./error-payloads.js";
import { parseMissionFile } from "./mission/parser.js";
import type { Workspace } from "./workspace.js";
import { defaultExecutorLogPath } from "./trace-quote.js";

export interface ResolvedRuntimeEnv {
  /** Absolute Git repo root */
  repo_root: string;
  /** Repo-relative mission path using forward slashes */
  mission_file: string;
  /** Absolute normalized path to mission file */
  mission_file_absolute: string;
  /** MSN id or empty string when not extracted */
  msn_id: string;
  skill_key: string;
  /** Absolute TMVC roots, newline-delimited string for shells */
  tmvc_roots_joined: string;
  forbidden_zones_joined: string;
  /** Absolute EXECUTOR_LOG path */
  executor_log: string;
  /** Effective cage (skill ∪ contract ∪ policy, tighten-only). */
  scope: EffectiveScope;
  /** The agent error file when one exists, else "" (read when the env is resolved; MSN-0463). */
  last_error_file: string;
}

/** A runtime refusal keeps today's exit 1 and message (MSN-0463 owner decision). */
const runtimeRefusal = (code: typeof GXT_ERROR.MISSION_SCHEMA_INVALID | typeof GXT_ERROR.INVALID_ARGUMENT, message: string) =>
  Effect.fail(refusal(code, `${CLI_NAME} runtime: ${message}`, { exitCode: EXIT_CODE.FAILURE }));

function toRepoRelativePosix(repoRoot: string, absolutePath: string): Effect.Effect<string, Refusal> {
  const rel = toPosixRel(repoRoot, path.resolve(absolutePath));
  if (rel.startsWith("..") || path.isAbsolute(rel)) return runtimeRefusal(GXT_ERROR.INVALID_ARGUMENT, "mission path outside repository");
  return Effect.succeed(rel);
}

function resolvePaths(repoRoot: string, rootsOrZones: readonly string[]): string[] {
  return rootsOrZones.map((r) =>
    path.resolve(repoRoot, r.replace(/\\/g, path.sep)),
  );
}

/**
 * Resolve executor runtime variables for a mission (manifest-aligned TMVC/forbidden zones).
 */
export function resolveRuntimeEnv(workspace: Workspace, missionRepoOrAbsPath: string): Effect.Effect<ResolvedRuntimeEnv, Refusal | FsError, FsService> {
  return Effect.gen(function* () {
  const { root, manifest } = workspace;
  const mission = yield* parseMissionFile(root, missionRepoOrAbsPath);
  const skillKey = mission.skillKey?.trim();
  if (!skillKey?.length) return yield* runtimeRefusal(GXT_ERROR.MISSION_SCHEMA_INVALID, `mission missing skill_key / Skill key (${mission.rawPath})`);

  const resolvedKey = skillKey;
  if (!manifest.skills[resolvedKey]) {
    return yield* runtimeRefusal(GXT_ERROR.MISSION_SCHEMA_INVALID, `manifest has no skill "${skillKey}". Rule 4.4: sync manifest with skills.`);
  }

  const missionAbs = path.resolve(mission.rawPath);
  const missionRel = yield* toRepoRelativePosix(root, missionAbs);
  const msnRaw = mission.msnId ?? "";
  const msn_id = /^MSN-\d{4}$/.test(msnRaw) ? msnRaw : "";

  const scope = yield* resolveEffectiveScope({ manifest, skillKey: resolvedKey, contract: mission.contract, policy: yield* loadPolicyBundleQuiet(root) });
  const tmvcAbs = resolvePaths(root, scope.tmvcRoots);
  const fzAbs = resolvePaths(root, scope.forbiddenZones);

  return {
    repo_root: path.resolve(root),
    mission_file: missionRel,
    mission_file_absolute: missionAbs,
    msn_id,
    skill_key: skillKey,
    tmvc_roots_joined: tmvcAbs.join("\n"),
    forbidden_zones_joined: fzAbs.join("\n"),
    executor_log: defaultExecutorLogPath(root),
    scope,
    last_error_file: (yield* exists(agentErrorAbsolutePath(root))) ? agentErrorAbsolutePath(root) : "",
  };
  });
}

export function resolvedRuntimeEnvToJsonPayload(r: ResolvedRuntimeEnv): Record<string, string> {
  return {
    GANTRY_REPO_ROOT: r.repo_root,
    GANTRY_MISSION_FILE: r.mission_file,
    GANTRY_MSN_ID: r.msn_id,
    GANTRY_SKILL_KEY: r.skill_key,
    GANTRY_TMVC_ROOTS_ABSOLUTE: r.tmvc_roots_joined,
    GANTRY_TMVC_ROOTS: r.scope.tmvcRoots.map((root) => root.replace(/\\/g, "/")).join(" "),
    GANTRY_FORBIDDEN_ZONES: r.forbidden_zones_joined,
    GANTRY_ALLOWED_IMPORTS: r.scope.allowedImports.join("\n"),
    GANTRY_BANNED_IMPORTS: r.scope.bannedImports.join("\n"),
    GANTRY_EXECUTOR_LOG: r.executor_log,
    GANTRY_LAST_ERROR_FILE: r.last_error_file,
  };
}
