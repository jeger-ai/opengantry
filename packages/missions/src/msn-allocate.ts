import path from "node:path";
import { Effect } from "effect";
import { GXT_ERROR } from "#core/error-codes.js";
import { EXIT_CODE } from "#core/exit-codes.js";
import { refusal, type RefusalOf } from "#core/refusal.js";
import type { FsError, FsService, GitService } from "#git/services.js";
import { gitRunOk } from "./git-io.js";
import { extractMsnIdFromMissionPath, isValidMsnId } from "./mission/parser.js";
import { listMissionFiles } from "./mission/resolution.js";

export const WORK_MSN_BAND_MAX = 8999;
export const UPGRADE_MSN_BAND_MIN = 9000;
const UPGRADE_MSN_BAND_MAX = 9099;

type MsnBand = "work" | "upgrade";

interface CollectUsedMsnIdsOptions {
  band?: MsnBand | "all";
  includeGitHistory?: boolean;
}

function msnNumeric(id: string): number {
  return Number.parseInt(id.replace("MSN-", ""), 10);
}

function inWorkBand(num: number): boolean {
  return num >= 1 && num <= WORK_MSN_BAND_MAX;
}

function inUpgradeBand(num: number): boolean {
  return num >= UPGRADE_MSN_BAND_MIN && num <= UPGRADE_MSN_BAND_MAX;
}

function bandFilter(num: number, band: MsnBand | "all"): boolean {
  if (band === "all") return true;
  return band === "work" ? inWorkBand(num) : inUpgradeBand(num);
}

function collectMsnIdsFromGitHistory(repoRoot: string, band: MsnBand | "all"): Effect.Effect<Set<string>, never, GitService> {
  return Effect.map(gitRunOk(repoRoot, ["log", "--grep=MSN-", "-100", "--format=%s"]), (r) => idsFromSubjects(r.ok && r.stdout.trim() ? r.stdout.split("\n").filter(Boolean) : [], band));
}

function idsFromSubjects(subjects: string[], band: MsnBand | "all"): Set<string> {
  const used = new Set<string>();
  for (const line of subjects) {
    const m = /\[MSN-(\d{4})\]/.exec(line);
    if (!m) continue;
    const id = `MSN-${m[1]!}`;
    if (!isValidMsnId(id)) continue;
    const num = msnNumeric(id);
    if (bandFilter(num, band === "all" ? "all" : "work")) used.add(id);
  }
  return used;
}

type Allocate<A> = Effect.Effect<A, FsError, FsService | GitService>;

export function collectUsedMsnIds(repoRoot: string, opts: CollectUsedMsnIdsOptions = {}): Allocate<Set<string>> {
  return Effect.gen(function* () {
    const band = opts.band ?? "all";
    const used = new Set<string>();
    const add = (id: string | null | undefined) => {
      if (id && isValidMsnId(id) && bandFilter(msnNumeric(id), band)) used.add(id);
    };
    for (const abs of yield* listMissionFiles(repoRoot)) {
      add(path.basename(abs).match(/^(MSN-\d{4})/)?.[1]);
      // An unreadable or malformed mission names no MSN.
      add(yield* extractMsnIdFromMissionPath(abs));
    }
    if (opts.includeGitHistory !== false && (band === "work" || band === "all")) {
      for (const id of yield* collectMsnIdsFromGitHistory(repoRoot, band)) used.add(id);
    }
    return used;
  });
}

type BandFull = RefusalOf<typeof GXT_ERROR.MSN_BAND_FULL>;
/** No free MSN in the band refuses GXT_MSN_BAND_FULL (exit 2; MSN-0461 owner decision), message unchanged. */
const bandFull = (message: string): Effect.Effect<never, BandFull> => Effect.fail(refusal(GXT_ERROR.MSN_BAND_FULL, message, { exitCode: EXIT_CODE.USAGE }));

export function allocateMsn(repoRoot: string, options: { band: MsnBand }): Effect.Effect<string, FsError | BandFull, FsService | GitService> {
  return Effect.gen(function* () {
    const used = yield* collectUsedMsnIds(repoRoot, { band: options.band, includeGitHistory: options.band === "work" });
    if (options.band === "work") {
      let max = 0;
      for (const id of used) max = Math.max(max, msnNumeric(id));
      const next = max + 1;
      if (next > WORK_MSN_BAND_MAX) return yield* bandFull(`gantry: no MSN available in work band 1-${WORK_MSN_BAND_MAX} (upgrade band starts at ${UPGRADE_MSN_BAND_MIN})`);
      return `MSN-${String(next).padStart(4, "0")}`;
    }
    for (let n = UPGRADE_MSN_BAND_MIN; n <= UPGRADE_MSN_BAND_MAX; n++) {
      const id = `MSN-${String(n).padStart(4, "0")}`;
      if (!used.has(id)) return id;
    }
    return yield* bandFull(`gantry upgrade: no MSN available in upgrade band ${UPGRADE_MSN_BAND_MIN}-${UPGRADE_MSN_BAND_MAX}`);
  });
}
