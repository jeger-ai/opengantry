import os from "node:os";

// MSN-0418 (#400 S2.1): the environment of a git child, in its own module so git.ts (the bridges) and git-service.ts
// (GitService) both use it without importing each other.
/**
 * Environment variables that tell git which repository to use (MSN-0266). git sets `GIT_DIR` for hooks run in a
 * linked worktree, so a child that inherits it acts on that repository whatever its cwd: the 2026-10-15 incident
 * had pre-push gate fixtures rewrite the real repository's config and push to its origin. Config variables
 * (`GIT_CONFIG_*`, `GIT_CONFIG_PARAMETERS`) are not on the list: the cage session push guard injects
 * `core.hooksPath` through them (ADR-0048 decision 5).
 */
export const GIT_REPO_LOCATION_ENV = [
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_COMMON_DIR",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_NAMESPACE",
] as const;

/** Copy of `env` without {@link GIT_REPO_LOCATION_ENV}, so git in a child finds its repository from its cwd. */
export function withoutGitRepoEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const copy: NodeJS.ProcessEnv = { ...env };
  for (const key of GIT_REPO_LOCATION_ENV) delete copy[key];
  return copy;
}

/**
 * Copy of the process env for a git child. The repository-location variables are removed from the
 * copy only (never from `process.env`) so `git -C <root>` is authoritative and cannot resolve
 * into a parent repository. git reads history as it was committed: a replace ref or a graft, which anyone who works in the
 * checkout can write, would show another base commit (MSN-0541).
 */
export function gitChildEnv(extra?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return withoutGitRepoEnv({ ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_NO_REPLACE_OBJECTS: "1", GIT_GRAFT_FILE: os.devNull, ...extra });
}
