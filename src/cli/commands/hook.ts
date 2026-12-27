/**
 * `gantry hook <name>` (ADR-0052 A8): the tracked `.githooks/*` scripts are one-line shims that call these, so the
 * hook logic lives in the CLI, is tested like any command, and the pre-push hook reads the ref lines git passes.
 */
import { Effect } from "effect";
import { EXIT_CODE } from "#core/exit-codes.js";
import path from "node:path";
import { CLI_NAME } from "#core/constants.js";
import { logError, logInfo, logWarn, setExitCode } from "../output/cli-io.js";
import { type CommandEffect, type CommandEnv, runCommandEffect, settled } from "../output/command-boundary.js";
import { writeTextInPlace } from "../output/files.js";
import { gitStagedNameOnly } from "#git/git-staged.js";
import { FsService, GitService } from "#git/services.js";
import { exists, gitRunOk } from "#missions/git-io.js";
import {
  TMVC_GUARD_STRICT_KEY,
  parsePrePushRefLines,
  pushRangesFromRefLines,
  fallbackPushBase,
  pathsChangedByUnpushedCommits,
  type PushRange,
} from "#missions/git/git-hooks.js";
import { parseMissionFile } from "#missions/mission/parser.js";
import { listMissionFiles, resolvePinnedMission } from "#missions/mission/resolution.js";
import { checkPerimeter } from "#missions/perimeter.js";
import { loadWorkspaceEffect, loadWorkspaceWithSkillSync } from "#missions/workspace.js";
import { runVerifyCore } from "../flows/verify-run.js";
import { runContractCheck } from "./contract.js";
import { runTmvcGuard } from "./tmvc-guard.js";
import { hookPinVerdict } from "#missions/substrate-version.js";
import { CLI_VERSION } from "../version.gen.js";

const SOURCE_EXT = new Set([".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"]);
const GOVERNANCE_RE = /^\.gitagent\/foreman\/MANIFEST\.(json|ya?ml)$|^\.gitagent\/planner\/RULES\.md$|\.gxt-skill\.yaml$/;
const MANIFEST_OR_SKILLS_RE = /^\.gitagent\/foreman\/MANIFEST\.(json|ya?ml)$|^skills\//;
const MISSION_FILE_RE = /^\.gitagent\/missions\/.*\.(ya?ml|md)$/is;

type Step<A> = Effect.Effect<A, unknown, CommandEnv>;

const repoRoot = Effect.flatMap(Effect.service(GitService), (git) => git.repoRoot(process.cwd()));
const lines = (r: { ok: boolean; stdout: string }): string[] => (r.ok ? r.stdout.split("\n").map((l) => l.trim()).filter((l) => l.length > 0) : []);

const strictGuardArmed = (root: string): Effect.Effect<boolean, never, GitService> =>
  process.env.GANTRY_TMVC_GUARD_STRICT === "1"
    ? Effect.succeed(true)
    : Effect.map(gitRunOk(root, ["config", "--get", TMVC_GUARD_STRICT_KEY]), (r) => r.ok && r.stdout.trim() === "true");

const stagedSourceFiles = (root: string) => Effect.map(gitStagedNameOnly(root), (files) => files.filter((f) => SOURCE_EXT.has(path.extname(f).toLowerCase())));

/** Run an advisory step: whatever exit code it sets is discarded. */
const advisory = <A, E, R>(step: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
  Effect.suspend(() => {
    const before = process.exitCode;
    return Effect.ensuring(step, Effect.sync(() => void (process.exitCode = before)));
  });

/** The shim sets GANTRY_HOOK_REQUIRE_PIN=1 when it runs an installed gantry: then only the pinned version runs (MSN-0381). */
export const pinnedHook = (name: string, hook: CommandEffect): CommandEffect =>
  process.env.GANTRY_HOOK_REQUIRE_PIN !== "1"
    ? hook
    : runCommandEffect(
        {},
        Effect.gen(function* () {
          const verdict = yield* hookPinVerdict(yield* repoRoot, CLI_VERSION);
          if (verdict.ok) return yield* hook;
          logError(`${name}: refused: ${verdict.message}`);
          setExitCode(EXIT_CODE.FAILURE);
        }),
      );

/** pre-commit: TMVC guard on the staged index (strict blocks), then an advisory contract import scan. */
export const runHookPreCommit: CommandEffect = runCommandEffect(
  {},
  Effect.gen(function* () {
    const root = yield* repoRoot;
    const mission = yield* resolvePinnedMission(root, { profile: "full" });
    if (!mission) {
      logInfo("pre-commit: no pinned mission — skipping TMVC guard (advisory)");
      return;
    }
    const strict = yield* strictGuardArmed(root);
    logInfo(
      strict
        ? `pre-commit: TMVC guard for ${mission}, strict (commit blocked on TMVC drift; bypass: git commit --no-verify)`
        : `pre-commit: TMVC guard for ${mission} (advisory default)`,
    );
    yield* runTmvcGuard({ mission, strict });
    const blocked = process.exitCode !== undefined && process.exitCode !== 0;
    const staged = yield* stagedSourceFiles(root);
    if (staged.length > 0) {
      logInfo(`pre-commit: ${CLI_NAME} contract check --mission ${mission} (advisory, ${String(staged.length)} staged source file(s))`);
      yield* advisory(runContractCheck({ mission, files: staged }));
    }
    if (blocked) setExitCode(EXIT_CODE.FAILURE);
  }),
);

const changedPaths = (root: string, range: PushRange, pathspec?: string): Effect.Effect<string[], never, GitService> =>
  Effect.map(gitRunOk(root, ["diff", "--name-only", "-z", "--diff-filter=ACMRT", `${range.base}..${range.head}`, ...(pathspec ? ["--", pathspec] : [])]), (r) => (r.ok ? r.stdout.split("\0").filter(Boolean) : []));

function pushRanges(root: string, stdinText: string, remote?: string): Step<PushRange[] | "deletion_only"> {
  const refs = parsePrePushRefLines(stdinText);
  if (refs.length > 0) return Effect.map(pushRangesFromRefLines(root, refs, remote), (ranges) => (ranges.length === 0 ? "deletion_only" : ranges));
  // Manual invocation: compare the checkout with its upstream, the remote's default branch, main or master.
  return Effect.map(fallbackPushBase(root, "HEAD", remote), (base) => (base ? [{ base, head: "HEAD" }] : []));
}

const verifyRangeMissions = (root: string, range: PushRange, remote: string): Step<boolean> =>
  Effect.gen(function* () {
    // Only missions that unpushed commits change; CI verifies the rest of the range (MSN-0432).
    const unpushed = yield* pathsChangedByUnpushedCommits(root, range.head, remote);
    const changed = yield* changedPaths(root, range, ".gitagent/missions/");
    const missions = yield* Effect.filter(
      changed.filter((p) => MISSION_FILE_RE.test(p) && !/(^|\/)README\.md$/i.test(p) && (unpushed === null || unpushed.has(p))),
      (p) => exists(path.join(root, p)),
    );
    for (const mission of missions.sort()) {
      logInfo(`pre-push: ${CLI_NAME} verify --mission ${mission} (--pre-push)`);
      const result = yield* runVerifyCore({ mission, prePush: true });
      if (!result.ok) {
        setExitCode(result.exitCode || 1);
        return false;
      }
    }
    return true;
  });

const governanceAdvisory = (root: string, range: PushRange, changed: readonly string[]): Step<void> =>
  Effect.gen(function* () {
    if (!changed.some((p) => GOVERNANCE_RE.test(p))) return;
    logInfo(`pre-push: ${CLI_NAME} perimeter (advisory)`);
    yield* advisory(
      Effect.gen(function* () {
        const { manifest } = yield* loadWorkspaceEffect();
        const result = yield* checkPerimeter(root, manifest, { baseRef: range.base, ci: false });
        for (const a of result.advisories) logWarn(a);
        for (const v of result.violations) logWarn(v.reason);
      }),
    );
  });

const manifestCheck = (changed: readonly string[]): Step<boolean> =>
  Effect.gen(function* () {
    if (!changed.some((p) => MANIFEST_OR_SKILLS_RE.test(p))) return true;
    logInfo("pre-push: manifest + skills/ Rule 4.4 sync (manifest / skills changed)");
    const { skillSync } = yield* loadWorkspaceWithSkillSync();
    for (const w of skillSync.warnings) logWarn(w);
    for (const e of skillSync.errors) logError(e);
    if (!skillSync.ok) setExitCode(EXIT_CODE.FAILURE);
    return skillSync.ok;
  });

/**
 * pre-push: for every pushed range, verify changed missions, advise on governance edits, check the manifest. Verify runs
 * each changed mission's gate_command, which is checkout code by design (B14): the hook is not a boundary, CI is.
 */
export const runHookPrePush = (target: { remote?: string; url?: string } = {}): CommandEffect =>
  runCommandEffect(
    {},
    Effect.gen(function* () {
      const stdinText = yield* Effect.promise(hookStdin);
      const root = yield* repoRoot;
      if (target.remote) logInfo(`pre-push: ${target.remote}${target.url ? ` (${target.url})` : ""}`);
      const ranges = yield* pushRanges(root, stdinText, target.remote);
      if (ranges === "deletion_only") {
        logInfo("pre-push: nothing to verify (ref deletion or nothing new)");
        return;
      }
      for (const range of ranges) {
        // Everything below reads the checkout: of another commit it would say nothing, or something wrong (MSN-0523).
        const [pushed, checkedOut] = lines(yield* gitRunOk(root, ["rev-parse", `${range.head}^{commit}`, "HEAD"]));
        if (pushed !== checkedOut) {
          logWarn(`pre-push: ${range.head.slice(0, 12)} is not checked out, so nothing is checked here; the checks of its pull request do that`);
          continue;
        }
        if (!(yield* verifyRangeMissions(root, range, target.remote ?? "origin"))) return;
        const changed = yield* changedPaths(root, range);
        yield* governanceAdvisory(root, range, changed);
        // No changed-code gate here: scripts/check-changed-code.sh is checkout code the candidate can write (MSN-0381); CI runs it.
        if (!(yield* manifestCheck(changed))) return;
      }
    }),
  );

/** post-checkout: an EXECUTOR_LOG.md on a feature branch, only when a mission has trace rows to quote it (MSN-0522); nothing outside a repository. */
export const runHookPostCheckout = (args: { prev?: string; next?: string; flag?: string }): CommandEffect =>
  runCommandEffect(
    {},
    Effect.gen(function* () {
      if ((args.flag ?? "0") !== "1") return;
      // eslint-disable-next-line no-restricted-syntax -- refusal-ok: outside a repository there is no log to create, as the catch was
      const root = yield* Effect.orElseSucceed(repoRoot, () => null);
      if (root === null) return;
      const branch = yield* gitRunOk(root, ["symbolic-ref", "-q", "--short", "HEAD"]);
      const name = branch.ok ? branch.stdout.trim() : "";
      if (!name || name === "main" || name === "master") return;
      const logFile = path.join(root, "EXECUTOR_LOG.md");
      if (yield* exists(logFile)) return;
      const missions = yield* Effect.forEach(yield* listMissionFiles(root), (file) => settled(parseMissionFile(root, file)));
      if (!missions.some((m) => m.ok && m.value.traceRows.length > 0)) return;
      const template = path.join(root, ".gitagent", "planner", "EXECUTOR_LOG.template.md");
      yield* writeTextInPlace(logFile, (yield* exists(template)) ? yield* (yield* FsService).readText(template) : "# EXECUTOR_LOG\n\n");
      logInfo(`post-checkout: created EXECUTOR_LOG.md for ${name}`);
    }),
  );

function hookStdin(): Promise<string> {
  if (process.stdin.isTTY) return Promise.resolve("");
  return new Promise((resolve) => {
    let data = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk: string) => {
      data += chunk;
    });
    process.stdin.on("end", () => resolve(data));
    process.stdin.on("error", () => resolve(data));
  });
}
