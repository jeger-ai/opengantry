import path from "node:path";
import { Effect } from "effect";
import { type FsError, FsService, type GitService } from "#git/services.js";
import { GIT_CONFIG_ALLOWED_SIGNERS, REL_PLANNER_SIGNING_PUB } from "#core/constants.js";
import { gitRunOk, trimmedOrNull } from "./git-io.js";

/** `git log --format=%G?` signature letter for a commit. */
type GitSignatureStatus = "G" | "U" | "B" | "X" | "Y" | "R" | "E" | "N" | string;

function gitCommitSignatureStatus(repoRoot: string, commitRef: string, signers: readonly string[]): Effect.Effect<GitSignatureStatus, never, GitService> {
  return Effect.map(gitRunOk(repoRoot, [...signers, "log", "-1", "--format=%G?%GS", commitRef]), (result) => {
    const status = result.ok ? result.stdout.trim() : "";
    return status.length > 0 && status !== "U" ? status.charAt(0) : "N"; // "U" without a signer: an SSH key nobody lists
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
  baseRef = "HEAD",
): Effect.Effect<PlannerStampSignatureCheck, FsError, FsService | GitService> {
  return Effect.gen(function* () {
    const file = yield* writeSigners(repoRoot, baseRef);
    const status = yield* gitCommitSignatureStatus(repoRoot, commitHash, file === null ? [] : ["-c", `${GIT_CONFIG_ALLOWED_SIGNERS}=${file}`]);
    return { ok: isGoodGitSignatureStatus(status), status };
  });
}

/** PLANNER.signing.pub as `baseRef` has it, as for bypass notes (MSN-0385), never the range's own; null when it has none. */
function writeSigners(repoRoot: string, baseRef: string): Effect.Effect<string | null, FsError, FsService | GitService> {
  return Effect.gen(function* () {
    const keys = yield* gitRunOk(repoRoot, ["cat-file", "blob", `${baseRef}:${REL_PLANNER_SIGNING_PUB}`]);
    if (!keys.ok) return null;
    const file = path.join((yield* gitRunOk(repoRoot, ["rev-parse", "--absolute-git-dir"])).stdout.trim(), "gantry-allowed-signers");
    yield* (yield* FsService).writeAtomic(file, keys.stdout);
    return file;
  });
}

interface AllowedSignersConfig {
  present: boolean;
  configured: boolean;
  path: string | null;
}

/** Point git at the base's PLANNER.signing.pub, or, while the base has none, at the one HEAD adds: a first key needs a way in. */
export function ensurePlannerAllowedSignersFile(repoRoot: string, baseRef: string): Effect.Effect<AllowedSignersConfig, FsError, FsService | GitService> {
  return Effect.gen(function* () {
    const file = (yield* writeSigners(repoRoot, baseRef)) ?? (yield* writeSigners(repoRoot, "HEAD"));
    if (file === null) return { present: false, configured: false, path: null };
    const ok = (yield* gitRunOk(repoRoot, ["config", GIT_CONFIG_ALLOWED_SIGNERS, file])).ok;
    return { present: true, configured: ok && trimmedOrNull(yield* gitRunOk(repoRoot, ["config", "--get", GIT_CONFIG_ALLOWED_SIGNERS])) === file, path: file };
  });
}
