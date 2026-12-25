import { Effect } from "effect";
import type { Refusal } from "#core/refusal.js";
import type { FsError, FsService, GitService } from "#git/services.js";
import { exists } from "#missions/git-io.js";
import { INIT_TAGGED_NEXT_STEPS, type AudienceNextStep } from "../output/audience-output.js";
import { currentReporter } from "../output/reporter.js";
import { EXIT_CODE } from "#core/exit-codes.js";
import path from "node:path";
import { CLI_NAME, REL_ARCHITECTURE_POINTER_YAML, REL_MANIFEST_YAML } from "#core/constants.js";
import { readLawFileAtEffect } from "#git/repo-text.js";
import { parseManifestSource } from "#core/manifest.js";
import { manifestExistsEffect } from "#missions/manifest.js";
import { logError, logInfo, logManagedAssetConflicts, reportMerged, setExitCode } from "../output/cli-io.js";
import { type CommandEffect, type CommandEnv, reportedBy, repoRootAtBoundary, runCommandEffect } from "../output/command-boundary.js";
import { reportUserFacingError } from "../output/errors.js";
import {
  isIntegrationIdeKey,
  loadIntegrationCompat,
  type IntegrationCompatManifest,
} from "#missions/integration-compat.js";
import { resolveTemplateRootFromModule } from "../init/templates-root.js";
import { resolveAssetsFromProfile, type InitAssetSpec } from "#missions/init/init-asset-catalog.js";
import {
  composeArchitecturePointer,
  serializeArchitecturePointer,
  composeIntegrationsDoc,
  recipeFilesExist,
} from "#missions/init/init-compose.js";
import {
  defaultInitProfile,
  mergeInitProfile,
  profileFromCliFlags,
  shouldRunInteractiveWizard,
  validateIntegrationsDocPath,
  type InitProfile,
} from "#missions/init/init-profile.js";
import {
  applyInitWrites,
  planInitAssets,
  type InitBodyTransform,
  type InitPlanResult,
  type PlannedWrite,
} from "#missions/init/init-plan.js";
import {
  mergeGitignoreFromTemplate,
  mergePrettierignoreFromTemplate,
} from "#missions/file-merge-gxt.js";
import { ensureSubstrateVersionOnInit } from "#missions/substrate-version.js";
import { ensurePlannerAllowlistOnInit } from "#missions/planner-identity.js";

export interface InitOptions {
  force?: boolean;
  yes?: boolean;
  dryRun?: boolean;
  tutorial?: boolean;
  cwd?: string;
  ides?: string;
  docsPath?: string;
  skills?: string;
  hooks?: boolean;
  noHooks?: boolean;
  ci?: boolean;
  noCi?: boolean;
  archSource?: string;
  archLocation?: string;
}

function planArchitecturePointerWrite(profile: InitProfile, repoRoot: string): Effect.Effect<PlannedWrite | null, FsError | Refusal, FsService> {
  return Effect.gen(function* () {
    if ((yield* readLawFileAtEffect(repoRoot, "architecture-pointer")) !== null) return null;
    const targetAbs = path.join(repoRoot, REL_ARCHITECTURE_POINTER_YAML.split("/").join(path.sep));
    const body = serializeArchitecturePointer(composeArchitecturePointer(profile));
    return { absoluteTarget: targetAbs, body, executable: false };
  });
}

function planIntegrationsDocWrite(
  profile: InitProfile,
  templatesRoot: string,
  repoRoot: string,
  compat: IntegrationCompatManifest,
): Effect.Effect<PlannedWrite | null, FsError | Refusal, FsService> {
  return Effect.gen(function* () {
    const rel = yield* validateIntegrationsDocPath(repoRoot, profile.integrationsDocPath);
    const targetAbs = path.join(repoRoot, rel.split("/").join(path.sep));
    if (yield* exists(targetAbs)) return null;
    const body = yield* composeIntegrationsDoc(profile, templatesRoot, compat);
    return { absoluteTarget: targetAbs, body, executable: false };
  });
}

function resolveProfile(
  options: InitOptions,
  repoRoot: string,
  templatesRoot: string,
): Effect.Effect<InitProfile | null, FsError | Refusal, FsService> {
  return Effect.gen(function* () {
    const partial = yield* profileFromCliFlags(options);
    if (shouldRunInteractiveWizard({ yes: options.yes, partial })) {
      // Lazy-load: the interactive wizard and its prompts (flows/prompts.ts) are not needed on non-interactive init paths.
      const { runInitInteractiveWizard } = yield* Effect.promise(() => import("../init/init-interactive.js"));
      return yield* runInitInteractiveWizard(repoRoot, templatesRoot, partial);
    }
    return mergeInitProfile(defaultInitProfile(), partial);
  });
}

type InitWorkspace = {
  repoRoot: string;
  templatesRoot: string;
  compat: IntegrationCompatManifest;
};

const usageError = (e: unknown): void => reportUserFacingError(e, EXIT_CODE.USAGE);

function loadInitWorkspace(options: InitOptions): Effect.Effect<InitWorkspace | null, never, GitService | FsService> {
  return Effect.gen(function* () {
    const repoRoot = yield* repoRootAtBoundary(options.cwd);
    if (repoRoot === null) return null;
    const load = Effect.gen(function* () {
      const templatesRoot = yield* resolveTemplateRootFromModule;
      const compat = yield* loadIntegrationCompat(templatesRoot);
      yield* recipeFilesExist(templatesRoot, compat);
      return { repoRoot, templatesRoot, compat };
    });
    return yield* reportedBy(load, usageError);
  });
}

function validateInitProfile(profile: InitProfile, repoRoot: string, compat: IntegrationCompatManifest): Effect.Effect<boolean, never, FsService> {
  return Effect.gen(function* () {
    const docPath = yield* reportedBy(validateIntegrationsDocPath(repoRoot, profile.integrationsDocPath), usageError);
    if (docPath === null) return false;
    profile.integrationsDocPath = docPath;
    for (const id of profile.ides) {
      if (!isIntegrationIdeKey(id) || !compat.integrations[id]) {
        logError(`init: unknown IDE key: ${id}`);
        setExitCode(EXIT_CODE.USAGE);
        return false;
      }
    }
    return true;
  });
}

function resolveInitAssetPlan(
  options: InitOptions,
  profile: InitProfile,
  assets: InitAssetSpec[],
  templatesRoot: string,
  repoRoot: string,
): Effect.Effect<{ plan: InitPlanResult; force: boolean } | null, FsError | Refusal, FsService> {
  return Effect.gen(function* () {
    const transformBody: InitBodyTransform | undefined = undefined;
    let force = options.force === true;
    let plan = yield* planInitAssets(assets, templatesRoot, repoRoot, force, transformBody);
    if (!plan.ok) return planFailed(plan);
    if (plan.conflicts.length === 0) {
      return { plan, force };
    }

    logManagedAssetConflicts(plan.conflicts);
    // Lazy-load: overwrite prompts only when managed-asset conflicts need resolution.
    const { canPromptInitOverwrite, promptOverwriteManagedAssets } = yield* Effect.promise(() => import("../init/init-interactive.js"));
    if (!canPromptInitOverwrite(options)) {
      logError("pass --force to overwrite without prompting");
      setExitCode(EXIT_CODE.USAGE);
      return null;
    }

    const overwrite = yield* promptOverwriteManagedAssets(plan.conflicts);
    if (overwrite !== true) {
      setExitCode(overwrite === null ? 1 : 2);
      return null;
    }

    force = true;
    plan = yield* planInitAssets(assets, templatesRoot, repoRoot, force, transformBody);
    if (!plan.ok) return planFailed(plan);
    return { plan, force };
  });
}

function logInitDryRun(
  repoRoot: string,
  profile: InitProfile,
  allWrites: PlannedWrite[],
  docWrite: PlannedWrite | null,
  pointerWrite: PlannedWrite | null,
): void {
  logInfo(`${CLI_NAME} init: dry-run — would write ${allWrites.length} file(s)`);
  for (const w of allWrites) {
    logInfo(`  - ${path.relative(repoRoot, w.absoluteTarget)}`);
  }
  if (docWrite) {
    logInfo(`${CLI_NAME} init: composed ${profile.integrationsDocPath} (${docWrite.body.length} bytes)`);
  }
  if (pointerWrite) {
    logInfo(`${CLI_NAME} init: composed ${REL_ARCHITECTURE_POINTER_YAML} (kind=${profile.architectureSource})`);
  }
}

export const runInit = (options: InitOptions = {}): CommandEffect =>
  runCommandEffect(
    {},
    Effect.gen(function* () {
      const workspace = yield* loadInitWorkspace(options);
      if (!workspace) return;

      const { repoRoot, templatesRoot, compat } = workspace;

      const tutorialOnly = options.tutorial === true && !options.dryRun && !options.force && (yield* manifestExistsEffect(repoRoot));
      if (tutorialOnly) {
        logInfo(`${CLI_NAME} init: substrate already present — tutorial only (skip re-scaffold)`);
      } else {
        const profile = yield* scaffoldSubstrate(options, repoRoot, templatesRoot, compat);
        if (profile === null) return;
        if (!options.tutorial) logInitNextSteps(profile);
      }
      yield* mergeFragments(repoRoot, templatesRoot);
      if (options.tutorial) {
        // Lazy-load: init-tutorial and its prompts are only used with --tutorial.
        const { runInitTutorial } = yield* Effect.promise(() => import("../init/init-tutorial.js"));
        yield* runInitTutorial();
      }
    }),
  );

/** Plan and write the substrate; null when that failed or a dry run only reported (both already said so). */
function scaffoldSubstrate(
  options: InitOptions,
  repoRoot: string,
  templatesRoot: string,
  compat: IntegrationCompatManifest,
): Effect.Effect<InitProfile | null, unknown, CommandEnv> {
  return Effect.gen(function* () {
    const profile = yield* resolveProfile(options, repoRoot, templatesRoot);
    if (!profile) {
      setExitCode(EXIT_CODE.FAILURE);
      return null;
    }
    if (!(yield* validateInitProfile(profile, repoRoot, compat))) return null;

    const assets = yield* resolveAssetsFromProfile(profile, compat, templatesRoot);
    const assetPlan = yield* resolveInitAssetPlan(options, profile, assets, templatesRoot, repoRoot);
    if (!assetPlan) return null;

    const { plan } = assetPlan;
    const docWrite = yield* planIntegrationsDocWrite(profile, templatesRoot, repoRoot, compat);
    const pointerWrite = yield* planArchitecturePointerWrite(profile, repoRoot);
    const composedWrites = [docWrite, pointerWrite].filter((w): w is PlannedWrite => w != null);
    const allWrites = [...plan.writes, ...composedWrites];

    if (options.dryRun) {
      logInitDryRun(repoRoot, profile, allWrites, docWrite, pointerWrite);
      return null;
    }

    yield* applyInitWrites(allWrites);
    const manifest = allWrites.find((w) => path.relative(repoRoot, w.absoluteTarget) === path.normalize(REL_MANIFEST_YAML));
    if (manifest) {
      const zones = new Set(Object.values(parseManifestSource({ kind: "yaml", rel: REL_MANIFEST_YAML, text: manifest.body }).skills).flatMap((s) => s.forbidden_zones));
      const there = yield* Effect.filter([...zones].filter((z) => !z.startsWith(".gitagent/")), (z) => exists(path.join(repoRoot, z)));
      if (there.length > 0) logInfo(`${CLI_NAME} init: the starter manifest forbids ${there.join(", ")}, which this repository has: every change there needs a mission. If you do not want that, edit forbidden_zones in ${REL_MANIFEST_YAML} before the first commit.`);
    }
    yield* ensureSubstrateVersionOnInit(repoRoot, templatesRoot);
    yield* ensurePlannerAllowlistOnInit(repoRoot);
    if (docWrite) {
      logInfo(`${CLI_NAME} init: wrote composed ${profile.integrationsDocPath}`);
    }
    if (pointerWrite) {
      logInfo(`${CLI_NAME} init: wrote composed ${REL_ARCHITECTURE_POINTER_YAML} (kind=${profile.architectureSource})`);
    }
    logInitSummary(plan.writes, plan.skippedUserMutable, plan.unchanged);
    return profile;
  });
}

/** Append the gitignore and prettierignore fragments and say what was appended. */
function mergeFragments(repoRoot: string, templatesRoot: string): Effect.Effect<void, FsError | Refusal, FsService> {
  return Effect.gen(function* () {
    reportMerged([yield* mergeGitignoreFromTemplate(repoRoot, templatesRoot), yield* mergePrettierignoreFromTemplate(repoRoot, templatesRoot)]);
  });
}

function planFailed(plan: InitPlanResult): null {
  if (plan.missingTemplate) logError(`init: missing template for ${plan.missingTemplate.targetPath} at ${plan.missingTemplate.templateAbs}`);
  setExitCode(EXIT_CODE.USAGE);
  return null;
}

function logInitSummary(
  writes: PlannedWrite[],
  skippedUserMutable: string[],
  unchanged: string[],
): void {
  logInfo(`${CLI_NAME} init: wrote ${writes.length} files`);
  if (skippedUserMutable.length > 0) {
    logInfo(`${CLI_NAME} init: preserved ${skippedUserMutable.length} existing user-managed files`);
  }
  if (unchanged.length > 0) {
    logInfo(`${CLI_NAME} init: ${unchanged.length} files already up to date`);
  }
}


function logInitNextSteps(profile?: InitProfile): void {
  const tagged: AudienceNextStep[] = [...INIT_TAGGED_NEXT_STEPS];
  if (profile?.integrationsDocPath) {
    tagged.push({ audience: "platform", step: `human IDE setup: ${profile.integrationsDocPath}` });
  }
  if (profile?.gitHooks === false) {
    const hookIdx = tagged.findIndex((t) => t.step.startsWith("git config core.hooksPath"));
    if (hookIdx >= 0) tagged.splice(hookIdx, 1);
  }
  currentReporter().nextSteps("next steps", [], tagged);
}
