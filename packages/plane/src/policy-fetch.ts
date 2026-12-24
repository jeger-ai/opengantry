// MSN-0447 (#400 S3.1b): the explicit policy pull over GitService and FsService. git is the network client (spec G7's
// named exception). The scratch clone is a scoped temp directory, removed when the pull ends, on failure too.
import path from "node:path";
import { Effect } from "effect";
import { GXT_ERROR } from "#core/error-codes.js";
import { EXIT_CODE } from "#core/exit-codes.js";
import { LAW_FILES, lawFileToYaml } from "#core/law-file.js";
import { type Refusal, refusal } from "#core/refusal.js";
import { REL_POLICY_POINTER_YAML } from "#core/constants.js";
import { readLawFileAtEffect, repoAbs } from "#git/repo-text.js";
import { type FsError, FsService, GitService } from "#git/services.js";
import { sha256File } from "./digests.js";
import { cachedBundlePath, FULL_COMMIT, parseOrgPolicyBundle } from "./policy-bundle.js";
import { policyPointerState } from "./policy-resolve.js";
import type { PolicyPointer } from "./policy-types.js";

export interface PolicyPullResult {
  pointer: PolicyPointer;
  cache_path: string;
  bundle_sha256: string;
  pinned_commit: string;
}

const unpinned = (message: string) => Effect.fail(refusal(GXT_ERROR.POLICY_UNPINNED, message));

/** Explicit network path (ADR-0026 / ADR-0042). Doctor and verify MUST NOT call this. */
export function pullOrgPolicy(root: string, workRoot?: string): Effect.Effect<PolicyPullResult, Refusal | FsError, GitService | FsService> {
  return Effect.scoped(
    Effect.gen(function* () {
      const file = yield* readLawFileAtEffect(root, "policy-pointer");
      if (!file) {
        return yield* Effect.fail(refusal(GXT_ERROR.INVALID_ARGUMENT, `${REL_POLICY_POINTER_YAML} is missing`, { hint: "add a POLICY.pointer.yaml pin", exitCode: EXIT_CODE.USAGE }));
      }
      const { pointer } = yield* policyPointerState(file);
      if (!pointer.source.url.trim()) return yield* unpinned(`${file.rel} source.url is empty`);
      const fs = yield* FsService;
      const git = yield* GitService;
      const scratchParent = workRoot ?? path.join(root, ".gitagent", "tmp");
      yield* fs.makeDirectory(scratchParent);
      const scratch = yield* fs.mkdtempScoped("policy-pull-", scratchParent);
      const run = (args: ReadonlyArray<string>) =>
        git.run(scratch, args).pipe(
          // eslint-disable-next-line no-restricted-syntax -- refusal-ok: GitBroken is a service failure, not a refusal; gitRun returned it as a failed run in 4.x
          Effect.catchTag("GitBroken", (e) => Effect.succeed({ ok: false, status: -1, stdout: "", stderr: e.message })),
        );
      const init = yield* run(["init"]);
      if (!init.ok) return yield* unpinned(`gantry policy pull: git init failed: ${init.stderr}`);
      const pin = pointer.pinned_commit.trim();
      if (pin && !FULL_COMMIT.test(pin)) return yield* unpinned(`${file.rel} pinned_commit ${JSON.stringify(pin)} is not a full commit id; empty it to pin what source.ref names`);
      const fetched = yield* run(["fetch", "--depth", "1", "--", pointer.source.url, pin || pointer.source.ref]);
      if (!fetched.ok) return yield* unpinned(`gantry policy pull: git fetch failed: ${fetched.stderr}`);
      const head = yield* run(["rev-parse", "FETCH_HEAD"]);
      if (!head.ok || !head.stdout.trim()) return yield* unpinned("policy pull: cannot resolve FETCH_HEAD");
      const commit = head.stdout.trim();
      const shown = yield* run(["show", `FETCH_HEAD:${pointer.bundle_path}`]);
      if (!shown.ok) return yield* Effect.fail(refusal(GXT_ERROR.POLICY_DRIFT, `bundle_path ${pointer.bundle_path} missing in policy repo`));
      const bundle = yield* parseOrgPolicyBundle(root, shown.stdout);
      if ((bundle.signers ?? []).length > 0 && !(yield* run(["verify-commit", commit])).ok) {
        return yield* Effect.fail(refusal(GXT_ERROR.POLICY_SIGNATURE_INVALID, `policy commit ${commit} failed git verify-commit`, { hint: "sign the policy commit with a key listed in signers[]" }));
      }
      const dest = cachedBundlePath(root, { ...pointer, pinned_commit: commit });
      yield* fs.makeDirectory(path.dirname(dest));
      yield* fs.writeAtomic(dest, shown.stdout);
      const sha = yield* sha256File(dest);
      const next: PolicyPointer = { ...pointer, pinned_commit: commit, bundle_sha256: sha };
      // Written back in the form found: a 3.x JSON pointer stays JSON until gantry migrate policy-pointer runs.
      const body = file.kind === "json" ? `${JSON.stringify(next, null, 2)}\n` : lawFileToYaml(LAW_FILES["policy-pointer"], next);
      yield* fs.writeAtomic(repoAbs(root, file.rel), body);
      return { pointer: next, cache_path: dest, bundle_sha256: sha, pinned_commit: commit };
    }),
  );
}
