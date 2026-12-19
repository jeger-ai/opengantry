import path from "node:path";
import { Effect } from "effect";
import { GXT_ERROR } from "#core/error-codes.js";
import { EXIT_CODE } from "#core/exit-codes.js";
import { refusal, type RefusalOf } from "#core/refusal.js";
import type { IntegrationIdeKey } from "../integration-compat.js";

export type SkillsPreset = "minimal" | "specimen";

/** Where code architecture docs live — unset means agents must ask before implementing. */
export type ArchitectureSourceKind = "unset" | "file" | "directory" | "external";

export interface InitProfile {
  ides: IntegrationIdeKey[];
  integrationsDocPath: string;
  skillsPreset: SkillsPreset;
  gitHooks: boolean;
  ciWorkflow: boolean;
  architectureSource: ArchitectureSourceKind;
  architectureLocation?: string;
  architectureAccessRequired?: boolean;
  architectureCredentialSlot?: string;
  architectureAuthHint?: string;
}

const DEFAULT_INTEGRATIONS_DOC_PATH = "docs/INTEGRATIONS.md";

export function defaultInitProfile(): InitProfile {
  return {
    ides: ["cursor"],
    integrationsDocPath: DEFAULT_INTEGRATIONS_DOC_PATH,
    skillsPreset: "specimen",
    gitHooks: true,
    ciWorkflow: true,
    architectureSource: "unset",
  };
}

type BadOption = RefusalOf<typeof GXT_ERROR.INVALID_ARGUMENT>;
/** An invalid init option refuses GXT_INVALID_ARGUMENT (exit 2; MSN-0459). */
const badOption = (message: string): Effect.Effect<never, BadOption> => Effect.fail(refusal(GXT_ERROR.INVALID_ARGUMENT, message, { exitCode: EXIT_CODE.USAGE }));

function parseArchitectureSource(raw: string): Effect.Effect<ArchitectureSourceKind, BadOption> {
  if (raw === "unset" || raw === "file" || raw === "directory" || raw === "external") return Effect.succeed(raw);
  return badOption("init: --arch-source must be unset, file, directory, or external");
}

function parseIdesCsv(raw: string): Effect.Effect<IntegrationIdeKey[], BadOption> {
  const parts = raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (parts.length === 0) return badOption("init: --ides requires at least one IDE key");
  return Effect.succeed(parts as IntegrationIdeKey[]);
}

export function validateIntegrationsDocPath(repoRoot: string, relPath: string): Effect.Effect<string, BadOption> {
  const normalized = relPath.replace(/\\/g, "/").replace(/^\/+/, "");
  if (normalized.includes("..")) return badOption("init: integrations doc path must not contain ..");
  if (path.isAbsolute(normalized)) return badOption("init: integrations doc path must be repo-relative");
  const abs = path.resolve(repoRoot, normalized);
  const rootResolved = path.resolve(repoRoot);
  if (abs !== rootResolved && !abs.startsWith(`${rootResolved}${path.sep}`)) return badOption("init: integrations doc path escapes repo root");
  return Effect.succeed(normalized);
}

export function profileFromCliFlags(opts: {
  ides?: string;
  docsPath?: string;
  skills?: string;
  hooks?: boolean;
  noHooks?: boolean;
  ci?: boolean;
  noCi?: boolean;
  archSource?: string;
  archLocation?: string;
}): Effect.Effect<Partial<InitProfile>, BadOption> {
  return Effect.gen(function* () {
  const partial: Partial<InitProfile> = {};
  if (opts.ides) partial.ides = yield* parseIdesCsv(opts.ides);
  if (opts.docsPath) partial.integrationsDocPath = opts.docsPath.replace(/\\/g, "/");
  if (opts.skills === "minimal" || opts.skills === "specimen") partial.skillsPreset = opts.skills;
  if (opts.noHooks === true || opts.hooks === false) partial.gitHooks = false;
  else if (opts.hooks === true) partial.gitHooks = true;
  if (opts.noCi === true || opts.ci === false) partial.ciWorkflow = false;
  else if (opts.ci === true) partial.ciWorkflow = true;
  if (opts.archSource) partial.architectureSource = yield* parseArchitectureSource(opts.archSource);
  if (opts.archLocation) partial.architectureLocation = opts.archLocation.replace(/\\/g, "/");
  return partial;
  });
}

export function mergeInitProfile(base: InitProfile, partial: Partial<InitProfile>): InitProfile {
  return {
    ides: partial.ides ?? base.ides,
    integrationsDocPath: partial.integrationsDocPath ?? base.integrationsDocPath,
    skillsPreset: partial.skillsPreset ?? base.skillsPreset,
    gitHooks: partial.gitHooks ?? base.gitHooks,
    ciWorkflow: partial.ciWorkflow ?? base.ciWorkflow,
    architectureSource: partial.architectureSource ?? base.architectureSource,
    architectureLocation: partial.architectureLocation ?? base.architectureLocation,
    architectureAccessRequired: partial.architectureAccessRequired ?? base.architectureAccessRequired,
    architectureCredentialSlot: partial.architectureCredentialSlot ?? base.architectureCredentialSlot,
    architectureAuthHint: partial.architectureAuthHint ?? base.architectureAuthHint,
  };
}

function hasFullCliProfile(partial: Partial<InitProfile>): boolean {
  return (
    partial.ides !== undefined &&
    partial.integrationsDocPath !== undefined &&
    partial.skillsPreset !== undefined &&
    partial.gitHooks !== undefined &&
    partial.ciWorkflow !== undefined
  );
}

export function shouldRunInteractiveWizard(options: {
  yes?: boolean;
  partial: Partial<InitProfile>;
}): boolean {
  if (options.yes) return false;
  if (!process.stdout.isTTY) return false;
  if (hasFullCliProfile(options.partial)) return false;
  return true;
}
