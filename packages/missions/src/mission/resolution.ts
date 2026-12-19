import { Effect } from "effect";
import { EXIT_CODE } from "#core/exit-codes.js";
import path from "node:path";
import { DEFAULT_ACTIVE_MISSION } from "#core/constants.js";
import { GXT_ERROR, gxtCodeFromGantryUserError } from "#core/error-codes.js";
import { refusal, type Refusal } from "#core/refusal.js";
import { type FsError, FsService } from "#git/services.js";
import { readGantryEnv } from "../config-namespace.js";
import { formatRepoRelative } from "#core/posix-path.js";

/** A mission-file read or write (MSN-0458). */
type Io<A> = Effect.Effect<A, FsError, FsService>;

const PIN_REL = [".gitagent", "missions", ".active-mission"] as const;

/** Something is at the path (following a final symlink, as existsSync did). */
const pathExists = (abs: string): Io<boolean> => Effect.flatMap(Effect.service(FsService), (fsys) => Effect.map(fsys.stat(abs, { follow: true }), (k) => k !== null));

export function resolveMissionFilePath(repoRoot: string, missionFilePath: string): string {
  return path.isAbsolute(missionFilePath)
    ? path.resolve(missionFilePath)
    : path.join(repoRoot, missionFilePath.replace(/\\/g, path.sep));
}

/** Absolute paths of files under `.gitagent/missions/` (non-recursive). */
export function listMissionFiles(root: string): Io<string[]> {
  return Effect.gen(function* () {
    const fsys = yield* FsService;
    const dir = path.join(root, ".gitagent", "missions");
    if (!(yield* pathExists(dir))) return [];
    const out: string[] = [];
    for (const name of yield* fsys.readDirectory(dir)) {
      if ((yield* fsys.stat(path.join(dir, name))) === "file") out.push(path.join(dir, name));
    }
    return out;
  });
}

export function pinMissionFile(repoRoot: string, missionAbs: string): Io<string> {
  return Effect.gen(function* () {
    const fsys = yield* FsService;
    const rel = formatRepoRelative(repoRoot, missionAbs);
    const pinPath = path.join(repoRoot, ...PIN_REL);
    yield* fsys.makeDirectory(path.dirname(pinPath));
    yield* fsys.writeAtomic(pinPath, `${rel}\n`);
    return rel;
  });
}

/** Resolve mission path, assert it exists, and pin as the active mission. */
export function pinActiveMission(repoRoot: string, missionPathOrAbs: string): Effect.Effect<string, FsError | Refusal, FsService> {
  return Effect.gen(function* () {
    const abs = resolveMissionFilePath(repoRoot, missionPathOrAbs);
    if (!(yield* pathExists(abs))) {
      return yield* Effect.fail(refusal(GXT_ERROR.PARSE_ERROR, `gantry mission pin: mission file not found: ${missionPathOrAbs}`, { exitCode: EXIT_CODE.USAGE }));
    }
    return yield* pinMissionFile(repoRoot, abs);
  });
}

/** Clear `.gitagent/missions/.active-mission`. Returns true if a pin was removed. */
export function clearActiveMissionPin(repoRoot: string): Io<boolean> {
  return Effect.gen(function* () {
    const fsys = yield* FsService;
    const pinPath = path.join(repoRoot, ...PIN_REL);
    if (!(yield* pathExists(pinPath))) return false;
    yield* fsys.remove(pinPath);
    return true;
  });
}

function resolveMissionFromCandidates(repoRoot: string, candidates: string[]): Io<string | null> {
  return Effect.gen(function* () {
    for (const c of candidates) {
      const trimmed = c.trim();
      if (!trimmed) continue;
      const abs = resolveMissionFilePath(repoRoot, trimmed);
      if (yield* pathExists(abs)) return formatRepoRelative(repoRoot, abs);
    }
    return null;
  });
}

type MissionResolutionProfile = "full" | "status" | "upgrade_apply";

interface MissionResolutionOptions {
  explicit?: string;
  profile?: MissionResolutionProfile;
  env?: NodeJS.ProcessEnv;
}

const ACTIVE_MISSION_YAML = ".gitagent/missions/ACTIVE_MISSION.yaml";

export function readActiveMissionPin(repoRoot: string): Io<string | null> {
  return Effect.gen(function* () {
    const fsys = yield* FsService;
    const pinPath = path.join(repoRoot, ...PIN_REL);
    if (!(yield* pathExists(pinPath))) return null;
    const line = (yield* fsys.readText(pinPath)).trim();
    return line.length > 0 ? line : null;
  });
}

export function buildMissionResolutionCandidates(
  _repoRoot: string,
  options: MissionResolutionOptions = {},
): Io<string[]> {
  return Effect.map(readActiveMissionPin(_repoRoot), (pin) => resolutionCandidates(options, pin));
}

function resolutionCandidates(options: MissionResolutionOptions, pin: string | null): string[] {
  const env = options.env ?? process.env;
  const profile = options.profile ?? "full";
  const out: string[] = [];

  if (options.explicit?.trim()) out.push(options.explicit.trim());

  if (profile === "full") {
    const missionEnv = readGantryEnv("MISSION", env);
    if (missionEnv) out.push(missionEnv);
  }
  if (profile === "full" || profile === "status") {
    if (env.GANTRY_MISSION_FILE?.trim()) out.push(env.GANTRY_MISSION_FILE.trim());
  }

  if (pin) out.push(pin);

  if (profile === "full") {
    out.push(DEFAULT_ACTIVE_MISSION);
    out.push(ACTIVE_MISSION_YAML);
  }

  return out;
}

export function resolvePinnedMission(repoRoot: string, options: MissionResolutionOptions = {}): Io<string | null> {
  return Effect.flatMap(buildMissionResolutionCandidates(repoRoot, options), (candidates) => resolveMissionFromCandidates(repoRoot, candidates));
}

/** The mission an upgrade apply runs: the explicit path, else the pin; neither refuses (MSN-0458). */
export function resolveMissionPathRequired(
  repoRoot: string,
  options: Omit<MissionResolutionOptions, "profile"> & { errorCode?: string } = {},
): Effect.Effect<string, FsError | Refusal, FsService> {
  return Effect.gen(function* () {
    const explicit = options.explicit?.trim();
    if (explicit) {
      const abs = resolveMissionFilePath(repoRoot, explicit);
      if (yield* pathExists(abs)) return abs;
      return yield* Effect.fail(refusal(gxtCodeFromGantryUserError(options.errorCode ?? "MISSION_NOT_FOUND"), `gantry: mission not found at ${explicit}`));
    }
    const rel = yield* resolvePinnedMission(repoRoot, { ...options, profile: "upgrade_apply" });
    if (rel) {
      const abs = resolveMissionFilePath(repoRoot, rel);
      if (yield* pathExists(abs)) return abs;
    }
    return yield* Effect.fail(
      refusal(GXT_ERROR.UPGRADE_MISSION_REQUIRED, "gantry upgrade apply: pass --mission <path> to the signed upgrade mission YAML", {
        hint: "Example: gantry upgrade apply --mission .gitagent/missions/MSN-9001.upgrade-v0.8.1.yaml",
        exitCode: EXIT_CODE.USAGE,
      }),
    );
  });
}
