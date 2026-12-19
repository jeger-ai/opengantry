import crypto from "node:crypto";
import { Cause, Effect } from "effect";
import { GXT_ERROR } from "#core/error-codes.js";
import { fromGantryUserError, refusal, type Refusal } from "#core/refusal.js";
import { type FsError, FsService, type GitService } from "#git/services.js";
import path from "node:path";
import YAML from "yaml";
import { EXIT_CODE } from "#core/exit-codes.js";
import { CLI_NAME } from "#core/constants.js";
import { errorMessage } from "#core/user-error.js";
import { fromPosix } from "#core/posix-path.js";
import { promoteFileAtomic } from "../atomic-fs.js";
import { assertPlannerMissionProof } from "../git/git-proof.js";
import {
  mergeGitignoreFromTemplate,
  mergePrettierignoreFromTemplate,
  type MergedFragment,
} from "../file-merge-gxt.js";
import { resolveMissionPathRequired } from "../mission/resolution.js";
import { assertMissionSchemaValid } from "../mission/validator.js";
import { assertMcpSubstrateUpgradeWritePaths, McpWriteDeniedError } from "../substrate-write-guard.js";
import { loadManifest } from "../manifest.js";
import { writeSubstrateVersionFile } from "../substrate-version.js";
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

function sha256File(absPath: string): Apply<string> {
  return Effect.flatMap(Effect.service(FsService), (fsys) => Effect.map(fsys.readBytes(absPath), (b) => crypto.createHash("sha256").update(b).digest("hex")));
}

function verifyStagedHashes(repoRoot: string, payload: UpgradePayload): Apply<void> {
  return Effect.gen(function* () {
    const tmpRoot = path.join(repoRoot, fromPosix(REL_UPGRADE_TMP));
    if (!(yield* exists(tmpRoot))) {
      return yield* Effect.fail(
        refusal(GXT_ERROR.UPGRADE_STAGING_MISSING, `${CLI_NAME} upgrade apply: staging directory missing at ${REL_UPGRADE_TMP}/ — re-run gantry upgrade plan --stage`, {
          hint: `Run \`gantry upgrade\` to regenerate staged files before apply.`,
          exitCode: EXIT_CODE.USAGE,
        }),
      );
    }
    const entries = Object.entries(payload.staged_hashes);
    if (entries.length === 0) {
      return yield* Effect.fail(refusal(GXT_ERROR.UPGRADE_EMPTY_MANIFEST, `${CLI_NAME} upgrade apply: upgrade_payload.staged_hashes is empty`, { exitCode: EXIT_CODE.USAGE }));
    }
    for (const [relPath, expectedHash] of entries) {
      const stageAbs = path.join(tmpRoot, fromPosix(relPath));
      if (!(yield* exists(stageAbs))) {
        return yield* Effect.fail(
          refusal(GXT_ERROR.UPGRADE_STAGING_DRIFT, `${CLI_NAME} upgrade apply: missing staged file ${relPath} under ${REL_UPGRADE_TMP}/`, {
            hint: "Re-run gantry upgrade to regenerate staging after mission was signed.",
            exitCode: EXIT_CODE.USAGE,
          }),
        );
      }
      if ((yield* sha256File(stageAbs)) !== expectedHash) {
        return yield* Effect.fail(
          refusal(GXT_ERROR.UPGRADE_HASH_MISMATCH, `${CLI_NAME} upgrade apply: staged file hash mismatch for ${relPath}`, {
            hint: "Staging directory was modified after plan. Re-run gantry upgrade and re-sign the mission.",
            exitCode: EXIT_CODE.USAGE,
          }),
        );
      }
    }
  });
}

/** Copy the staged files into a fresh apply dir, then promote each atomically into the repository. */
function stageAndPromote(repoRoot: string, payload: UpgradePayload, applyTmpRoot: string): Apply<void> {
  return Effect.gen(function* () {
    const fsys = yield* FsService;
    const tmpRoot = path.join(repoRoot, fromPosix(REL_UPGRADE_TMP));
    yield* fsys.remove(applyTmpRoot, { recursive: true });
    yield* fsys.makeDirectory(applyTmpRoot);
    const promotions: Array<{ staged: string; target: string }> = [];
    for (const relPath of payload.planned_writes) {
      const stagedAbs = path.join(applyTmpRoot, fromPosix(relPath));
      yield* fsys.makeDirectory(path.dirname(stagedAbs));
      yield* fsys.writeAtomic(stagedAbs, yield* fsys.readBytes(path.join(tmpRoot, fromPosix(relPath))));
      promotions.push({ staged: stagedAbs, target: path.join(repoRoot, fromPosix(relPath)) });
    }
    for (const { staged, target } of promotions) {
      yield* fsys.makeDirectory(path.dirname(target));
      // promoteFileAtomic ports with atomic-fs.ts (S3.7); a rejection stays its own error, as it was.
      yield* Effect.promise(() => promoteFileAtomic(staged, target));
    }
  });
}

interface RunUpgradeApplyOptions {
  repoRoot: string;
  mission?: string;
  templatesRoot: string;
}

/** The mission's upgrade payload; a schema or payload problem refuses GXT_UPGRADE_INVALID_MISSION with its message. */
function missionPayload(repoRoot: string, missionAbs: string): Apply<UpgradePayload> {
  return Effect.gen(function* () {
    const fsys = yield* FsService;
    const missionBody = yield* fsys.readText(missionAbs);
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
    const payload = yield* missionPayload(repoRoot, missionAbs);

    const warnings: string[] = [];
    // eslint-disable-next-line no-restricted-syntax -- refusal-ok: any git-proof failure is the blocked result with its message, as the catch was
    const proof = yield* Effect.exit(assertPlannerMissionProof(repoRoot, missionAbs, { warnings }));
    if (proof._tag === "Failure") return { status: "blocked", message: errorMessage(Cause.squash(proof.cause)) } satisfies UpgradeApplyResult;

    try {
      assertMcpSubstrateUpgradeWritePaths(loadManifest(repoRoot), payload.planned_writes);
    } catch (e) {
      if (e instanceof McpWriteDeniedError) return yield* Effect.fail(fromGantryUserError(e));
      throw e;
    }

    yield* verifyStagedHashes(repoRoot, payload);

    const tmpRoot = path.join(repoRoot, fromPosix(REL_UPGRADE_TMP));
    const applyTmpRoot = path.join(repoRoot, fromPosix(REL_UPGRADE_APPLY_TMP));
    yield* Effect.ensuring(
      Effect.flatMap(stageAndPromote(repoRoot, payload, applyTmpRoot), () => Effect.sync(() => writeSubstrateVersionFile(repoRoot, payload.to_version, "gantry upgrade --apply"))),
      // eslint-disable-next-line no-restricted-syntax -- refusal-ok: cleanup is best effort and never replaces the outcome
      Effect.ignore(Effect.andThen(fsys.remove(applyTmpRoot, { recursive: true }), fsys.remove(tmpRoot, { recursive: true }))),
    );

    const merged: MergedFragment[] = yield* Effect.sync(() => [mergeGitignoreFromTemplate(repoRoot, templatesRoot), mergePrettierignoreFromTemplate(repoRoot, templatesRoot)]);
    const appliedPaths = payload.planned_writes;
    const message = [
      `${CLI_NAME} upgrade: applied substrate ${payload.from_version} → ${payload.to_version}`,
      `Updated ${appliedPaths.length} managed asset(s).`,
      "Next: restart Cursor, confirm MCP enabled, run gantry doctor.",
    ].join("\n");

    return { status: "applied", message, to_version: payload.to_version, applied_paths: appliedPaths, warnings, merged } satisfies UpgradeApplyResult;
  });
}
