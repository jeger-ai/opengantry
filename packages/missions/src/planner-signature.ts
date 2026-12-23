import path from "node:path";
import { Effect } from "effect";
import { type FsError, FsService, type GitService } from "#git/services.js";
import { GIT_CONFIG_ALLOWED_SIGNERS, REL_PLANNER_SIGNING_PUB } from "#core/constants.js";
import { sha256Hex } from "#core/canonical-json.js";
import { gitRunOk } from "./git-io.js";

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

export function checkPlannerStampSignature(repoRoot: string, commitHash: string, baseRef?: string): Effect.Effect<PlannerStampSignatureCheck, FsError, FsService | GitService> {
  return Effect.gen(function* () {
    // Without a base (a local run) the machine's own git config decides, as in 4.x.
    const status = yield* gitCommitSignatureStatus(repoRoot, commitHash, baseRef === undefined ? [] : yield* plannerSignerArgs(repoRoot, [baseRef]));
    return { ok: isGoodGitSignatureStatus(status), status };
  });
}

/**
 * git options that verify SSH signatures against PLANNER.signing.pub as the first of `refs` that has it holds it, never
 * the range's own; with none, against no key at all instead of whatever the machine's git config trusts. The file is
 * named by its content, so checks of different bases never see each other's, and nothing is written to the git config.
 */
export function plannerSignerArgs(repoRoot: string, refs: readonly string[]): Effect.Effect<string[], FsError, FsService | GitService> {
  return Effect.gen(function* () {
    let keys = "";
    for (const ref of refs) {
      const blob = yield* gitRunOk(repoRoot, ["cat-file", "blob", `${ref}:${REL_PLANNER_SIGNING_PUB}`]);
      if (!blob.ok) continue;
      keys = blob.stdout; // an empty file lists nobody; only a missing one is a first setup
      break;
    }
    const gitDir = (yield* gitRunOk(repoRoot, ["rev-parse", "--absolute-git-dir"])).stdout.trim();
    const file = path.join(gitDir, `gantry-signers-${sha256Hex(keys).slice(0, 16)}`);
    yield* (yield* FsService).writeAtomic(file, keys);
    return ["-c", `${GIT_CONFIG_ALLOWED_SIGNERS}=${file}`];
  });
}
