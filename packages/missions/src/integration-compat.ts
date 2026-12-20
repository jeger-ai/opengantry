import { Effect } from "effect";
import { GXT_ERROR } from "#core/error-codes.js";
import { EXIT_CODE } from "#core/exit-codes.js";
import { refusal, type RefusalOf } from "#core/refusal.js";
import { type FsError, FsService } from "#git/services.js";
import path from "node:path";

export const INTEGRATION_IDE_KEYS = [
  "cursor",
  "claude-code",
  "codex-cli",
  "opencode",
  "junie",
  "antigravity",
  "cline",
  "aider",
  "openhands",
] as const;

export type IntegrationIdeKey = (typeof INTEGRATION_IDE_KEYS)[number];

/** How session bootstrap is invoked for this integration (not all tools run project hooks). */
const BOOTSTRAP_MODES = ["hook", "shell_wrapper", "manual_recipe"] as const;
type BootstrapMode = (typeof BOOTSTRAP_MODES)[number];

interface IntegrationCompatEntry {
  display_name: string;
  verified_date: string;
  docs_url: string;
  recipe_file: string;
  canonical_paths: string[];
  deprecated_paths: string[];
  /** hook = IDE sessionStart; shell_wrapper = gxt-shell-agent.sh; manual_recipe = documented only */
  bootstrap_mode: BootstrapMode;
  hooks_schema_version?: number;
  cli_probe?: string[] | null;
  disambiguation?: string;
}

export interface IntegrationCompatManifest {
  schema_version: string;
  opengantry_version: string;
  /** Repo-relative path under templates/ for init asset catalog JSON. */
  asset_catalog?: string;
  integrations: Record<IntegrationIdeKey, IntegrationCompatEntry>;
}

export function isIntegrationIdeKey(key: string): key is IntegrationIdeKey {
  return (INTEGRATION_IDE_KEYS as readonly string[]).includes(key);
}

type BrokenInstall = RefusalOf<typeof GXT_ERROR.TEMPLATES_MISSING>;
/** A broken compat manifest is a broken install: GXT_TEMPLATES_MISSING (exit 2; MSN-0461), message unchanged. */
const broken = (message: string): Effect.Effect<never, BrokenInstall> =>
  Effect.fail(refusal(GXT_ERROR.TEMPLATES_MISSING, `integration compat: ${message}`, { exitCode: EXIT_CODE.USAGE }));

export function loadIntegrationCompat(templatesRoot: string): Effect.Effect<IntegrationCompatManifest, BrokenInstall | FsError, FsService> {
  return Effect.gen(function* () {
    const fsys = yield* FsService;
    const text = yield* fsys.readText(path.join(templatesRoot, "integrations/compatibility.json"));
    // A file that is not JSON stays the parser's own error (a defect), as it was.
    const raw = yield* Effect.sync(() => JSON.parse(text) as IntegrationCompatManifest);
    yield* validateIntegrationCompat(raw);
    return raw;
  });
}

export function validateIntegrationCompat(manifest: IntegrationCompatManifest): Effect.Effect<void, BrokenInstall> {
  if (manifest.schema_version !== "1") return broken(`unsupported schema_version ${manifest.schema_version}`);
  for (const key of INTEGRATION_IDE_KEYS) {
    const entry = manifest.integrations[key];
    if (!entry) return broken(`missing entry for ${key}`);
    if (!entry.recipe_file) return broken(`${key} missing recipe_file`);
    if (!entry.display_name) return broken(`${key} missing display_name`);
    if (!entry.bootstrap_mode || !(BOOTSTRAP_MODES as readonly string[]).includes(entry.bootstrap_mode)) return broken(`${key} missing or invalid bootstrap_mode`);
    if (entry.bootstrap_mode === "hook" && entry.hooks_schema_version == null) return broken(`${key} hook mode requires hooks_schema_version`);
  }
  return Effect.void;
}

export function integrationWizardLabel(entry: IntegrationCompatEntry): string {
  return `${entry.display_name} (verified ${entry.verified_date})`;
}
