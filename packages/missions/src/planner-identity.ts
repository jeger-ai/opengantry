import path from "node:path";
import { Effect } from "effect";
import { type FsError, FsService, type GitService } from "#git/services.js";
import { fromPosix } from "#core/posix-path.js";
import { CLI_NAME } from "#core/constants.js";
import {
  ENV_PLANNER_EMAILS,
  GIT_CONFIG_PLANNER_EMAILS,
  readGantryEnv,
  readGantryGitConfig,
} from "./config-namespace.js";
import { exists, gitRunOk, textIfPresent, trimmedOrNull } from "./git-io.js";

/** Planner identity reads (MSN-0461). */
type Identity<A> = Effect.Effect<A, FsError, FsService | GitService>;

export const REL_PLANNER_ALLOWLIST = ".gitagent/foreman/PLANNER.allowlist" as const;
export const REL_PLANNER_ALLOWLIST_LOCAL = ".gitagent/foreman/PLANNER.allowlist.local" as const;

type PlannerIdentitySource =
  | "allowlist_file"
  | "allowlist_local"
  | "git_config"
  | "env"
  | "git_user_email"
  | "unset";

interface ResolvedPlannerIdentity {
  emails: string[];
  source: PlannerIdentitySource;
  /** Human-readable detail for doctor / errors */
  detail: string;
}

function normalizeEmailList(raw: string): string[] {
  const parts = raw
    .split(/[\n,]+/)
    .map((s) => s.replace(/#.*$/, "").trim().toLowerCase())
    .filter((s) => s.length > 0 && s.includes("@"));
  return [...new Set(parts)];
}

function readAllowlistFile(repoRoot: string, relPath: string): Effect.Effect<string[], FsError, FsService> {
  return Effect.map(textIfPresent(path.join(repoRoot, fromPosix(relPath))), (text) => (text === null ? [] : normalizeEmailList(text)));
}

function readGitConfigPlannerEmails(repoRoot: string): Effect.Effect<string[], never, GitService> {
  return Effect.map(readGantryGitConfig(repoRoot, "plannerEmails"), (raw) => (raw ? normalizeEmailList(raw) : []));
}

function readGitUserEmail(repoRoot: string): Effect.Effect<string | null, never, GitService> {
  return Effect.map(gitRunOk(repoRoot, ["config", "--local", "--get", "user.email"]), (r) => trimmedOrNull(r)?.toLowerCase() ?? null);
}

/** Legacy env-only parser (tests / explicit CI override). */
export function parsePlannerEmailsFromEnv(): string[] {
  const raw = readGantryEnv("PLANNER_EMAILS");
  if (!raw) return [];
  return normalizeEmailList(raw);
}

/**
 * Resolve Planner legislation allowlist for a repository.
 * Repo-local sources win over shell env so multi-project developers are not cross-contaminated.
 */
export function resolvePlannerEmails(repoRoot: string): Identity<ResolvedPlannerIdentity> {
  return Effect.gen(function* () {
  const team = yield* readAllowlistFile(repoRoot, REL_PLANNER_ALLOWLIST);
  const local = yield* readAllowlistFile(repoRoot, REL_PLANNER_ALLOWLIST_LOCAL);
  const mergedFile = [...new Set([...team, ...local])];
  if (mergedFile.length > 0) {
    const sources: string[] = [];
    if (team.length > 0) sources.push(REL_PLANNER_ALLOWLIST);
    if (local.length > 0) sources.push(REL_PLANNER_ALLOWLIST_LOCAL);
    return {
      emails: mergedFile,
      source: local.length > 0 && team.length === 0 ? "allowlist_local" : "allowlist_file",
      detail: sources.join(" + "),
    };
  }

  const fromGitConfig = yield* readGitConfigPlannerEmails(repoRoot);
  if (fromGitConfig.length > 0) {
    return {
      emails: fromGitConfig,
      source: "git_config",
      detail: `git config ${GIT_CONFIG_PLANNER_EMAILS}`,
    };
  }

  const fromEnv = parsePlannerEmailsFromEnv();
  if (fromEnv.length > 0) {
    return {
      emails: fromEnv,
      source: "env",
      detail: ENV_PLANNER_EMAILS,
    };
  }

  const gitEmail = yield* readGitUserEmail(repoRoot);
  if (gitEmail) {
    return {
      emails: [gitEmail],
      source: "git_user_email",
      detail: "git config user.email (implicit single Planner)",
    };
  }

  return { emails: [], source: "unset", detail: "no Planner identity configured" } satisfies ResolvedPlannerIdentity;
  });
}

function serializePlannerAllowlist(emails: string[]): string {
  const unique = [...new Set(emails.map((e) => e.trim().toLowerCase()).filter((e) => e.includes("@")))];
  return `${unique.join("\n")}\n`;
}

export function writePlannerAllowlistLocal(repoRoot: string, emails: string[]): Effect.Effect<void, FsError, FsService> {
  return Effect.gen(function* () {
    const fsys = yield* FsService;
    const abs = path.join(repoRoot, fromPosix(REL_PLANNER_ALLOWLIST_LOCAL));
    yield* fsys.makeDirectory(path.dirname(abs));
    yield* fsys.writeAtomic(abs, serializePlannerAllowlist(emails));
  });
}

/** Create gitignored local allowlist from repo git user.email when missing. */
export function ensurePlannerAllowlistOnInit(repoRoot: string): Identity<boolean> {
  return Effect.gen(function* () {
    if (yield* exists(path.join(repoRoot, fromPosix(REL_PLANNER_ALLOWLIST_LOCAL)))) return false;
    if ((yield* readAllowlistFile(repoRoot, REL_PLANNER_ALLOWLIST)).length > 0) return false;
    const gitEmail = yield* readGitUserEmail(repoRoot);
    if (!gitEmail) return false;
    yield* writePlannerAllowlistLocal(repoRoot, [gitEmail]);
    return true;
  });
}

export function plannerIdentitySetupHint(_repoRoot: string): string {
  return [
    `for the team and CI: add the Planner's email to ${REL_PLANNER_ALLOWLIST} and commit it; on this machine:`,
    `echo "$(git config user.email)" >> ${REL_PLANNER_ALLOWLIST_LOCAL}`,
    `or: git config ${GIT_CONFIG_PLANNER_EMAILS} "$(git config user.email)"`,
    `or: ${CLI_NAME} planner set "$(git config user.email)"`,
    `# env ${ENV_PLANNER_EMAILS} is CI-only fallback; prefer repo-local config`,
  ].join("\n       ");
}
