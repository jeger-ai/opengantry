import { canonicalJson } from "#core/canonical-json.js";
import path from "node:path";
import { Clock, Effect } from "effect";
import type { Refusal } from "#core/refusal.js";
import { type FsError, FsService, type GitService } from "#git/services.js";
import { CLI_NAME } from "#core/constants.js";
import { fromPosix, toPosixRel } from "#core/posix-path.js";
import { mergeGitignoreFromTemplate, mergePrettierignoreFromTemplate } from "../file-merge-gxt.js";
import { loadIntegrationCompat } from "../integration-compat.js";
import { resolveAssetsFromProfile, templatesMissing } from "../init/init-asset-catalog.js";
import { planInitAssets } from "../init/init-plan.js";
import {
  alreadyCurrentMessage,
  compareSemver,
  legacyVersionWarning,
  readInstalledSubstrateVersion,
  REL_SUBSTRATE_VERSION,
  upgradeCommand,
} from "../substrate-version.js";
import {
  buildUpgradeFileChanges,
  groupUpgradeChangesByCategory,
  inferInitProfileFromRepo,
  presentOptInAssets,
  upgradeEligibleAssets,
} from "./upgrade-plan-catalog.js";
import {
  buildUpgradeMissionYaml,
  parseUpgradePayloadFromMissionBody,
  resolveUpgradeMsn,
  semverSlug,
  writeStagedFiles,
} from "./upgrade-plan-scaffold.js";
import {
  REL_UPGRADE_TMP,
  type RunUpgradePlanOptions,
  type UpgradePayload,
  type UpgradePlanResult,
} from "./upgrade-plan-types.js";

function resolveUpgradeVersionGate(
  installed: Effect.Success<ReturnType<typeof readInstalledSubstrateVersion>>,
  bundled: string,
  legacyWarning: string | null,
  packageName: string,
): UpgradePlanResult | null {
  if (compareSemver(bundled, installed.version) < 0) {
    return {
      status: "downgrade_blocked",
      from_version: installed.version,
      to_version: bundled,
      message: `${CLI_NAME} upgrade: bundled version ${bundled} is older than installed ${installed.version} — downgrade blocked`,
    };
  }

  if (compareSemver(installed.version, bundled) >= 0) {
    return {
      status: "already_current",
      from_version: installed.version,
      to_version: bundled,
      installed_source: installed.source,
      message: alreadyCurrentMessage(installed.version, bundled, packageName),
      legacy_warning: legacyWarning,
    };
  }

  return null;
}

export function runUpgradePlan(options: RunUpgradePlanOptions): Effect.Effect<UpgradePlanResult, Refusal | FsError, FsService | GitService> {
  return Effect.gen(function* () {
    const repoRoot = path.resolve(options.repoRoot);
    const templatesRoot = options.templatesRoot;
    const compat = yield* loadIntegrationCompat(templatesRoot);
    const installed = yield* readInstalledSubstrateVersion(repoRoot);
    const bundled = compat.opengantry_version;
    const legacyWarning = legacyVersionWarning(installed.source);

    const versionGate = resolveUpgradeVersionGate(installed, bundled, legacyWarning, options.packageName);
    if (versionGate) return versionGate;

    const profile = yield* inferInitProfileFromRepo(repoRoot, templatesRoot);
    const resolved = yield* resolveAssetsFromProfile(profile, compat, templatesRoot);
    const assets = upgradeEligibleAssets([...resolved, ...(yield* presentOptInAssets(repoRoot, templatesRoot))]);
    // The user's own files that differ from the new templates: the upgrade leaves them and names them.
    const own = yield* planInitAssets(resolved.filter((a) => a.mode === "scaffold_only" && a.targetPath !== REL_SUBSTRATE_VERSION), templatesRoot, repoRoot, false);
    const yours = own.skippedUserMutable;
    const plan = yield* planInitAssets(assets, templatesRoot, repoRoot, true);
    const missing = own.missingTemplate ?? plan.missingTemplate;
    if (missing) return yield* templatesMissing(`${CLI_NAME} upgrade: asset planning failed (missing template for ${missing.targetPath} at ${missing.templateAbs})`);

    if (plan.writes.length === 0) {
      const staged = yield* Effect.flatMap(FsService, (fsys) => fsys.stat(path.join(repoRoot, fromPosix(REL_UPGRADE_TMP))));
      const unfinished = `\nStaged files of an unfinished apply are in ${REL_UPGRADE_TMP}/. Finish it: ${upgradeCommand(installed.version, bundled)} apply --mission <the upgrade mission>`;
      return {
        status: "no_changes",
        from_version: installed.version,
        to_version: bundled,
        message: `${CLI_NAME} upgrade: no managed_strict asset changes detected${staged === null ? "" : unfinished}`,
        unchanged: plan.unchanged,
        skipped_scaffold_only: yours,
        legacy_warning: legacyWarning,
      } satisfies UpgradePlanResult;
    }

    const msnId = yield* resolveUpgradeMsn(repoRoot, options.msn, bundled);
    const plannedWrites = plan.writes.map((w) => toPosixRel(repoRoot, w.absoluteTarget));
    const missionRel = `.gitagent/missions/${msnId}.upgrade-v${semverSlug(bundled)}.yaml`;
    const missionAbs = path.join(repoRoot, fromPosix(missionRel));
    const suggestedHumanAction = `git add ${missionRel}\ngit commit -m "[${msnId}] approve substrate upgrade to v${bundled}"`;

    const fileChanges = yield* buildUpgradeFileChanges(repoRoot, plan.writes);
    const shared: UpgradePlanResult = {
      status: "planned",
      from_version: installed.version,
      to_version: bundled,
      mission_rel: missionRel,
      suggested_human_action: suggestedHumanAction,
      planned_writes: plannedWrites,
      skipped_scaffold_only: yours,
      unchanged: plan.unchanged,
      legacy_warning: legacyWarning,
      file_changes: fileChanges,
      changes_by_category: groupUpgradeChangesByCategory(fileChanges),
    };

    if (options.dryRun) return shared;

    const fsys = yield* FsService;
    const stagedHashes = yield* writeStagedFiles(repoRoot, plan.writes);
    const merged = yield* Effect.all([mergeGitignoreFromTemplate(repoRoot, templatesRoot), mergePrettierignoreFromTemplate(repoRoot, templatesRoot)]);
    const payload: UpgradePayload = {
      from_version: installed.version,
      to_version: bundled,
      staged_root: REL_UPGRADE_TMP,
      planned_writes: plannedWrites,
      skipped_scaffold_only: yours,
      staged_hashes: stagedHashes,
      created_at: new Date(yield* Clock.currentTimeMillis).toISOString(),
    };
    // eslint-disable-next-line no-restricted-syntax -- refusal-ok: no file, or one that is no upgrade mission, is written anew
    const earlier = yield* Effect.exit(Effect.flatMap(fsys.readText(missionAbs), parseUpgradePayloadFromMissionBody));
    // The same plan again keeps the file, with its approval and the Planner's notes.
    if (earlier._tag === "Failure" || canonicalJson({ ...earlier.value, created_at: payload.created_at }) !== canonicalJson(payload)) {
      yield* fsys.makeDirectory(path.dirname(missionAbs));
      yield* fsys.writeAtomic(missionAbs, buildUpgradeMissionYaml({ msnId, fromVersion: installed.version, toVersion: bundled, payload }));
    }
    return { ...shared, mission_path: missionAbs, merged };
  });
}
