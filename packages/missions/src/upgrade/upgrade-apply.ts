import { canonicalJson, sha256Hex } from "#core/canonical-json.js";
import { Cause, Effect } from "effect";
import { GXT_ERROR } from "#core/error-codes.js";
import { refusal, type Refusal } from "#core/refusal.js";
import { type FsError, FsService, type GitService } from "#git/services.js";
import path from "node:path";
import YAML from "yaml";
import { EXIT_CODE } from "#core/exit-codes.js";
import { CLI_NAME } from "#core/constants.js";
import { errorMessage } from "#core/user-error.js";
import { fromPosix, toPosixRel } from "#core/posix-path.js";
import { promoteFileAtomic } from "../atomic-fs.js";
import { loadInitAssetCatalog } from "../init/init-asset-catalog.js";
import { assertPlannerMissionProof, findPlannerStamp } from "../git/git-proof.js";
import { mergeGitignoreFromTemplate, mergePrettierignoreFromTemplate, type MergedFragment } from "../file-merge-gxt.js";
import { resolveMissionPathRequired } from "../mission/resolution.js";
import { assertMissionSchemaValid } from "../mission/validator.js";
import { assertMcpSubstrateUpgradeWritePaths, isMcpWriteDenied } from "../substrate-write-guard.js";
import { loadManifestEffect } from "../manifest.js";
import { readMissionAtCommit } from "../mission-verify/interrogation.js";
import { crossesMajor, npmSpec, writeSubstrateVersionFile } from "../substrate-version.js";
import { parseUpgradePayloadFromMissionBody } from "./upgrade-plan-scaffold.js";
import { REL_UPGRADE_TMP, type UpgradePayload } from "./upgrade-plan-types.js";

const REL_UPGRADE_APPLY_TMP = ".gitagent/.upgrade-apply-tmp" as const;

export interface UpgradeApplyResult {
  status: "applied" | "blocked";
  message: string;
  to_version?: string;
  applied_paths?: string[];
  /** Git-proof advisories on the upgrade mission's stamp. */
  warnings?: string[];
  /** The .gitignore and .prettierignore fragment merges. */
  merged?: MergedFragment[];
}

type Apply<A> = Effect.Effect<A, Refusal | FsError, FsService | GitService>;

const exists = (abs: string): Apply<boolean> => Effect.flatMap(Effect.service(FsService), (fsys) => Effect.map(fsys.stat(abs, { follow: true }), (k) => k !== null));

/** The staged files the approved payload names, each read once and checked against its hash; the catalog, not the staged file, says which are executable. */
function approvedFiles(repoRoot: string, templatesRoot: string, payload: UpgradePayload): Apply<{ rel: string; bytes: Uint8Array; executable: boolean }[]> {
  const fail = (code: "UPGRADE_STAGING_MISSING" | "UPGRADE_EMPTY_MANIFEST" | "UPGRADE_STAGING_DRIFT" | "UPGRADE_HASH_MISMATCH", message: string, hint?: string) =>
    Effect.fail(refusal(GXT_ERROR[code], `${CLI_NAME} upgrade apply: ${message}`, { ...(hint ? { hint } : {}), exitCode: EXIT_CODE.USAGE }));
  return Effect.gen(function* () {
    const fsys = yield* FsService;
    const catalog = yield* loadInitAssetCatalog(templatesRoot);
    const tmpRoot = path.join(repoRoot, fromPosix(REL_UPGRADE_TMP));
    if (!(yield* exists(tmpRoot))) return yield* fail("UPGRADE_STAGING_MISSING", `staging directory missing at ${REL_UPGRADE_TMP}/ — re-run gantry upgrade plan --stage`, "Run `gantry upgrade` to regenerate staged files before apply.");
    if (Object.keys(payload.staged_hashes).length === 0) return yield* fail("UPGRADE_EMPTY_MANIFEST", "upgrade_payload.staged_hashes is empty");
    return yield* Effect.forEach(payload.planned_writes, (rel) =>
      Effect.gen(function* () {
        const staged = path.join(tmpRoot, fromPosix(rel));
        if (!(yield* exists(staged))) return yield* fail("UPGRADE_STAGING_DRIFT", `missing staged file ${rel} under ${REL_UPGRADE_TMP}/`, "Re-run gantry upgrade to regenerate staging after mission was signed.");
        const bytes = yield* fsys.readBytes(staged);
        if (sha256Hex(bytes) !== payload.staged_hashes[rel]) return yield* fail("UPGRADE_HASH_MISMATCH", `staged file hash mismatch for ${rel}`, "Staging directory was modified after plan. Re-run gantry upgrade and re-sign the mission.");
        return { rel, bytes, executable: catalog.some((a) => a.targetPath === rel && a.executable === true) };
      }),
    );
  });
}

/** Copy the staged files into a fresh apply dir, then promote each atomically into the repository; an executable stays one. */
function stageAndPromote(repoRoot: string, files: Effect.Success<ReturnType<typeof approvedFiles>>, applyTmpRoot: string): Apply<void> {
  return Effect.gen(function* () {
    const fsys = yield* FsService;
    yield* fsys.remove(applyTmpRoot, { recursive: true });
    yield* fsys.makeDirectory(applyTmpRoot);
    const stagedAt = (rel: string): string => path.join(applyTmpRoot, fromPosix(rel));
    for (const { rel, bytes, executable } of files) {
      yield* fsys.makeDirectory(path.dirname(stagedAt(rel)));
      yield* fsys.writeAtomic(stagedAt(rel), bytes);
      if (executable) yield* fsys.chmod(stagedAt(rel), 0o755); // git skips a hook that is not executable
    }
    for (const { rel } of files) {
      const target = path.join(repoRoot, fromPosix(rel));
      yield* fsys.makeDirectory(path.dirname(target));
      yield* promoteFileAtomic(stagedAt(rel), target);
    }
  });
}

interface RunUpgradeApplyOptions {
  repoRoot: string;
  mission?: string;
  templatesRoot: string;
}

/** The mission's upgrade payload; a schema or payload problem refuses GXT_UPGRADE_INVALID_MISSION with its message. */
function missionPayload(repoRoot: string, missionAbs: string, missionBody: string): Apply<UpgradePayload> {
  return Effect.gen(function* () {
    const parsed = Effect.gen(function* () {
      const data = yield* Effect.try({ try: () => YAML.parse(missionBody) as unknown, catch: (e) => refusal(GXT_ERROR.UPGRADE_INVALID_MISSION, errorMessage(e), { exitCode: EXIT_CODE.USAGE }) });
      yield* assertMissionSchemaValid(repoRoot, data, missionAbs);
      return yield* parseUpgradePayloadFromMissionBody(missionBody);
    });
    // eslint-disable-next-line no-restricted-syntax -- refusal-ok: every schema or payload problem is the one invalid-mission refusal, its message kept, as before
    return yield* Effect.mapError(parsed, (e) => refusal(GXT_ERROR.UPGRADE_INVALID_MISSION, e.message, { exitCode: EXIT_CODE.USAGE }));
  });
}

export function runUpgradeApply(options: RunUpgradeApplyOptions): Apply<UpgradeApplyResult> {
  return Effect.gen(function* () {
    const fsys = yield* FsService;
    const repoRoot = path.resolve(options.repoRoot);
    const templatesRoot = options.templatesRoot;
    const missionAbs = yield* resolveMissionPathRequired(repoRoot, { explicit: options.mission });
    const payload = yield* missionPayload(repoRoot, missionAbs, yield* fsys.readText(missionAbs));

    const warnings: string[] = [];
    // eslint-disable-next-line no-restricted-syntax -- refusal-ok: any git-proof failure is the blocked result with its message, as the catch was
    const proof = yield* Effect.exit(assertPlannerMissionProof(repoRoot, missionAbs, { warnings }));
    if (proof._tag === "Failure") return { status: "blocked", message: errorMessage(Cause.squash(proof.cause)) } satisfies UpgradeApplyResult;

    // What the Planner approved is written, not what the working tree says since.
    const missionRel = toPosixRel(repoRoot, missionAbs);
    const stamp = yield* findPlannerStamp(repoRoot, proof.value, missionRel);
    const approved = stamp && (yield* readMissionAtCommit(repoRoot, stamp.hash, missionRel));
    const law = (p: UpgradePayload): string => canonicalJson({ ...p, created_at: null });
    if (!approved || law(yield* missionPayload(repoRoot, missionAbs, approved)) !== law(payload)) {
      return { status: "blocked", message: `${CLI_NAME} upgrade apply: upgrade_payload in ${missionRel} is not what the Planner approved; restore the file, or have the Planner commit it again` } satisfies UpgradeApplyResult;
    }

    const manifest = yield* loadManifestEffect(repoRoot);
    try {
      assertMcpSubstrateUpgradeWritePaths(manifest, payload.planned_writes);
    } catch (e) {
      if (isMcpWriteDenied(e)) return yield* Effect.fail(e);
      throw e;
    }

    const files = yield* approvedFiles(repoRoot, templatesRoot, payload);

    const tmpRoot = path.join(repoRoot, fromPosix(REL_UPGRADE_TMP));
    const applyTmpRoot = path.join(repoRoot, fromPosix(REL_UPGRADE_APPLY_TMP));
    // The pin comes last, and the staged files stay until it is written, so an apply that was cut short can run again.
    const applied = Effect.gen(function* () {
      yield* stageAndPromote(repoRoot, files, applyTmpRoot);
      const fragments: MergedFragment[] = yield* Effect.all([mergeGitignoreFromTemplate(repoRoot, templatesRoot), mergePrettierignoreFromTemplate(repoRoot, templatesRoot)]);
      yield* writeSubstrateVersionFile(repoRoot, payload.to_version, "gantry upgrade --apply");
      return fragments;
    });
    // eslint-disable-next-line no-restricted-syntax -- refusal-ok: cleanup is best effort and never replaces the outcome
    const quietly = (dir: string) => Effect.ignore(fsys.remove(dir, { recursive: true }));
    const merged = yield* Effect.ensuring(applied, quietly(applyTmpRoot));
    yield* quietly(tmpRoot);

    const appliedPaths = payload.planned_writes;
    const record = `gantry verify --mission ${/^[\w./-]+$/.test(missionRel) ? missionRel : `'${missionRel.replaceAll("'", "'\\''")}'`} --record`;
    const message = [
      `${CLI_NAME} upgrade: applied substrate ${payload.from_version} → ${payload.to_version}`,
      `Updated ${appliedPaths.length} managed asset(s).`,
      crossesMajor(payload.from_version, payload.to_version)
        ? `Next: npm install -g ${npmSpec(payload.to_version)} (the hooks now refuse ${payload.from_version.split(".")[0]!}.x), then commit the upgrade and run gantry doctor.`
        : "Next: commit the upgrade and run gantry doctor.",
      `Before the pull request: ${record}, and commit the record. With Cursor: restart it and check that MCP is enabled.`,
    ].join("\n");

    return { status: "applied", message, to_version: payload.to_version, applied_paths: appliedPaths, warnings, merged } satisfies UpgradeApplyResult;
  });
}
