import { Effect } from "effect";
import type { GitService } from "#git/services.js";
import { gitRunOk, trimmedOrNull } from "./git-io.js";

/** Canonical env and git config namespaces (user-facing). One prefix each since 4.0 (ADR-0052 A9). */
const ENV_PREFIX = "GANTRY_" as const;
const GIT_CONFIG_PREFIX = "gantry." as const;

export const ENV_PLANNER_EMAILS = "GANTRY_PLANNER_EMAILS" as const;
export const GIT_CONFIG_PLANNER_EMAILS = "gantry.plannerEmails" as const;

/** Read GANTRY_<suffix>; blank counts as unset. */
export function readGantryEnv(suffix: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const value = env[`${ENV_PREFIX}${suffix}`]?.trim();
  return value || undefined;
}

function readGitConfigKey(repoRoot: string, key: string): Effect.Effect<string | null, never, GitService> {
  return Effect.gen(function* () {
    return trimmedOrNull(yield* gitRunOk(repoRoot, ["config", "--local", "--get", key])) ?? trimmedOrNull(yield* gitRunOk(repoRoot, ["config", "--global", "--get", key]));
  });
}

/** Read gantry.<suffix> from the local git config, then the global one. */
export function readGantryGitConfig(repoRoot: string, suffix: string): Effect.Effect<string | null, never, GitService> {
  return readGitConfigKey(repoRoot, `${GIT_CONFIG_PREFIX}${suffix}`);
}
