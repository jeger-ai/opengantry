import path from "node:path";
import { Effect } from "effect";
import { type FsError, FsService, type GitService } from "#git/services.js";
import { GIT_CONFIG_ALLOWED_SIGNERS, REL_PLANNER_SIGNING_PUB } from "#core/constants.js";
import { gitRunOk, trimmedOrNull } from "./git-io.js";

/** `git log --format=%G?` signature letter for a commit. */
type GitSignatureStatus = "G" | "U" | "B" | "X" | "Y" | "R" | "E" | "N" | string;

function gitCommitSignatureStatus(repoRoot: string, commitRef: string): Effect.Effect<GitSignatureStatus, never, GitService> {
  return Effect.map(gitRunOk(repoRoot, ["log", "-1", `--format=%G?`, commitRef]), (result) => {
    const status = result.ok ? result.stdout.trim() : "";
    return status.length > 0 ? status.charAt(0) : "N";
  });
}

/** Good signature per git (%G? = G or U). */
export function isGoodGitSignatureStatus(status: GitSignatureStatus): boolean {
  return status === "G" || status === "U";
}

interface PlannerStampSignatureCheck {
  ok: boolean;
  status: GitSignatureStatus;
}

export function checkPlannerStampSignature(
  repoRoot: string,
  commitHash: string,
): Effect.Effect<PlannerStampSignatureCheck, never, GitService> {
  return Effect.map(gitCommitSignatureStatus(repoRoot, commitHash), (status) => ({ ok: isGoodGitSignatureStatus(status), status }));
}

interface AllowedSignersConfig {
  present: boolean;
  configured: boolean;
  path: string | null;
}

/** Point git at PLANNER.signing.pub when present so SSH commit signatures verify. */
export function ensurePlannerAllowedSignersFile(repoRoot: string): Effect.Effect<AllowedSignersConfig, FsError, FsService | GitService> {
  return Effect.gen(function* () {
  const fsys = yield* FsService;
  if ((yield* fsys.stat(path.join(repoRoot, REL_PLANNER_SIGNING_PUB), { follow: true })) !== "file") {
    return { present: false, configured: false, path: null };
  }
  const ok = (yield* gitRunOk(repoRoot, ["config", GIT_CONFIG_ALLOWED_SIGNERS, REL_PLANNER_SIGNING_PUB])).ok;
  const current = trimmedOrNull(yield* gitRunOk(repoRoot, ["config", "--get", GIT_CONFIG_ALLOWED_SIGNERS]));
  return {
    present: true,
    configured: ok && current === REL_PLANNER_SIGNING_PUB,
    path: REL_PLANNER_SIGNING_PUB,
  };
  });
}
