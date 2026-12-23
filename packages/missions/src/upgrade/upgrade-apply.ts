import crypto from "node:crypto";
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
import { assertPlannerMissionProof } from "../git/git-proof.js";
import {
  mergeGitignoreFromTemplate,
  mergePrettierignoreFromTemplate,
  type MergedFragment,
} from "../file-merge-gxt.js";
import { resolveMissionPathRequired } from "../mission/resolution.js";
import { assertMissionSchemaValid } from "../mission/validator.js";
import { assertMcpSubstrateUpgradeWritePaths, isMcpWriteDenied } from "../substrate-write-guard.js";
import { loadManifestEffect } from "../manifest.js";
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

/** Copy the staged files into a fresh apply dir, then promote each atomically into the repository; an executable stays one. */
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
      const source = path.join(tmpRoot, fromPosix(relPath));
      yield* fsys.writeAtomic(stagedAbs, yield* fsys.readBytes(source));
      // git skips a hook that is not executable.
      if (((yield* fsys.info(source))?.mode ?? 0) & 0o111) yield* fsys.chmod(stagedAbs, 0o755);
      promotions.push({ staged: stagedAbs, target: path.join(repoRoot, fromPosix(relPath)) });
    }
    for (const { staged, target } of promotions) {
      yield* fsys.makeDirectory(path.dirname(target));
      yield* promoteFileAtomic(staged, target);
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

    const manifest = yield* loadManifestEffect(repoRoot);
    try {
      assertMcpSubstrateUpgradeWritePaths(manifest, payload.planned_writes);
    } catch (e) {
      if (isMcpWriteDenied(e)) return yield* Effect.fail(e);
      throw e;
    }

    yield* verifyStagedHashes(repoRoot, payload);

    const tmpRoot = path.join(repoRoot, fromPosix(REL_UPGRADE_TMP));
    const applyTmpRoot = path.join(repoRoot, fromPosix(REL_UPGRADE_APPLY_TMP));
    // The pin comes last, and the staged files stay until it is written, so an apply that was cut short can run again.
    const applied = Effect.gen(function* () {
      yield* stageAndPromote(repoRoot, payload, applyTmpRoot);
      const fragments: MergedFragment[] = yield* Effect.all([mergeGitignoreFromTemplate(repoRoot, templatesRoot), mergePrettierignoreFromTemplate(repoRoot, templatesRoot)]);
      yield* writeSubstrateVersionFile(repoRoot, payload.to_version, "gantry upgrade --apply");
      return fragments;
    });
    // eslint-disable-next-line no-restricted-syntax -- refusal-ok: cleanup is best effort and never replaces the outcome
    const quietly = (dir: string) => Effect.ignore(fsys.remove(dir, { recursive: true }));
    const merged = yield* Effect.ensuring(applied, quietly(applyTmpRoot));
    yield* quietly(tmpRoot);

    const appliedPaths = payload.planned_writes;
    const rel = toPosixRel(repoRoot, missionAbs);
    const record = `gantry verify --mission ${/^[\w./-]+$/.test(rel) ? rel : `'${rel.replaceAll("'", "'\\''")}'`} --record`;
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
