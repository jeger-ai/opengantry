/**
 * Trusted automation loader (ADR-0052 step 5b): reads `.gitagent/config.yaml` (or the 3.x config.json), the manifest and git, and asks the core
 * evaluator whether a commit or a PR range may pass without a mission.
 */
import path from "node:path";
import YAML from "yaml";
import {
  evaluateTrustedAutomation,
  isMsnEnforcedPath,
  isSubstrateHardDeniedPath,
  msnEnforcedLaw,
  msnEnforcedPrefixes,
  substrateHardDenyLaw,
  parseNumstatTotal,
  parseTrustedAutomationRules,
  rulesForActor,
  workflowVersionPinOnly,
  type TrustedAutomationRule,
  type TrustedAutomationVerdict,
} from "#core/trusted-automation.js";
import { dependencyFileKind, lockfileUpdateProblem, manifestUpdateProblem } from "#core/dependency-update.js";
import type { Manifest } from "#core/manifest.js";
import { CLI_NAME } from "#core/constants.js";
import { patternCoversPath } from "#core/path-glob.js";
import { Effect } from "effect";
import { GXT_ERROR } from "#core/error-codes.js";
import { EXIT_CODE } from "#core/exit-codes.js";
import { refusal, type Refusal } from "#core/refusal.js";
import { type FsError, type FsService, GitService } from "#git/services.js";
import type { PathLaw } from "#core/path-law.js";
import { resolveOrgPolicyOrThrow } from "#plane/policy-resolve.js";
import { perimeterLawFor } from "./perimeter.js";
import { LAW_FILES, parseLawFileDocument, selectLawFileSource } from "#core/law-file.js";
import { exists, gitOutput, gitRunOk } from "./git-io.js";

/** The trusted-automation reads (MSN-0462): a failed git read refuses GXT_VERIFY_GIT_FAILED at exit 1, as the CI checks gave. */
type Trust<A> = Effect.Effect<A, Refusal | FsError, GitService | FsService>;

/** The trusted_automation rules at `rev`, the base of the range under check, never its head; a config that does not parse refuses GXT_PARSE_ERROR (exit 1; MSN-0462 owner decision). */
export function loadTrustedAutomationRules(root: string, rev: string): Trust<TrustedAutomationRule[]> {
  return Effect.gen(function* () {
    const source = selectLawFileSource(LAW_FILES.config, yield* blobAt(root, rev, LAW_FILES.config.yaml), yield* blobAt(root, rev, LAW_FILES.config.json));
    if (!source) return [];
    let parsed: unknown;
    try {
      parsed = parseLawFileDocument(source);
    } catch (e) {
      return yield* Effect.fail(
        refusal(GXT_ERROR.PARSE_ERROR, `trusted_automation: invalid ${source.kind.toUpperCase()} in ${source.rel}: ${e instanceof Error ? e.message : String(e)}`, { exitCode: EXIT_CODE.FAILURE }),
      );
    }
    return parseTrustedAutomationRules(parsed);
  });
}

/** What a change needs a mission for: the fixed substrate prefixes, every skill's tmvc_roots and forbidden_zones, and the zones of the org floor (MSN-0515); a floor that cannot be read refuses. */
export function manifestMsnEnforcedLaw(root: string, manifest: Manifest): Effect.Effect<PathLaw, Refusal, FsService> {
  return Effect.map(resolveOrgPolicyOrThrow(root), ({ bundle }) => {
    const zones = [...Object.values(manifest.skills).flatMap((s) => s.forbidden_zones), ...(bundle?.manifest_constraints?.forbidden_zones_add ?? [])];
    return msnEnforcedLaw(msnEnforcedPrefixes([...Object.values(manifest.skills).map((s) => s.tmvc_roots), zones.map((z) => (/^(\.\/)+$/.test(z) ? "." : z))]));
  });
}

/** Why a path needs a mission although no skill has its edit roots there: the zones of the manifest that cover it. */
export function zoneNotes(manifest: Manifest, files: readonly string[]): string[] {
  const elsewhere = msnEnforcedLaw(msnEnforcedPrefixes(Object.values(manifest.skills).map((s) => s.tmvc_roots)));
  const only = files.filter((f) => !isMsnEnforcedPath(f, elsewhere));
  const zones = new Set(Object.values(manifest.skills).flatMap((s) => s.forbidden_zones).filter((z) => only.some((f) => patternCoversPath(z, f))));
  return [...zones].map((z) => `  ${z} is a forbidden zone of the manifest (.gitagent/foreman/): a change there needs a mission under a skill that does not forbid it, such as substrate`);
}

/** The manifest's zones that the repository has, `.gitagent/` left out (gantry init); one that cannot be read is not named. */
export const zonesPresent = (root: string, manifest: Manifest): Effect.Effect<string[], never, FsService> =>
  // eslint-disable-next-line no-restricted-syntax -- refusal-ok: a notice only, which must not stop init
  Effect.filter([...new Set(Object.values(manifest.skills).flatMap((s) => s.forbidden_zones))].filter((z) => !z.startsWith(".gitagent/")), (z) => Effect.orElseSucceed(exists(path.join(root, z)), () => false));

/** Git reads here decide eligibility: a failed or cut-short read throws, never "no files" or "0 lines" (MSN-0389). */
function lines(root: string, args: string[]): Trust<string[]> {
  // -z lists names as they are: a tab at the end or a backslash belongs to the name.
  return Effect.map(gitOutput(root, args), (out) => (args.includes("-z") ? out.split("\0") : out.split("\n").map((l) => l.trim())).filter(Boolean));
}

/** --root: a root commit lists every file it adds, never nothing (MSN-0393). */
function commitChangedFiles(root: string, sha: string): Trust<string[]> {
  return lines(root, ["diff-tree", "--root", "--no-commit-id", "--name-only", "-z", "-r", sha]);
}

/** A commit git shows without a parent: a root commit, or in a shallow clone possibly its boundary. */
function noParentReason(root: string, sha: string): Trust<string> {
  return Effect.map(gitOutput(root, ["rev-parse", "--is-shallow-repository"]), (out) =>
    out.trim() === "true"
      ? `commit ${sha.slice(0, 7)} has no parent in this shallow clone (shallow boundary: fetch more history)`
      : `commit ${sha.slice(0, 7)} is a root commit: every file is added, with no earlier version to judge it against`,
  );
}

function commitAuthorEmail(root: string, sha: string): Effect.Effect<string, never, GitService> {
  return Effect.map(gitRunOk(root, ["log", "-1", "--format=%ae", sha]), (r) => (r.ok ? r.stdout.trim().toLowerCase() : ""));
}

function numstat(root: string, args: string[]): Trust<number> {
  return Effect.map(gitOutput(root, args), (out) => (/^-\t-\t/m.test(out) ? Infinity : parseNumstatTotal(out))); // a file git calls binary has no line count
}

/** The file at a commit, null only when git lists nothing there; a failed read refuses GXT_VERIFY_GIT_FAILED (exit 1). */
function blobAt(root: string, commit: string, file: string): Trust<string | null> {
  return Effect.flatMap(Effect.service(GitService), (git) =>
    git.blobAt(root, commit, file).pipe(
      // eslint-disable-next-line no-restricted-syntax -- refusal-ok: a failed read is the git refusal with today's message, never "absent"
      Effect.mapError((e) =>
        refusal(GXT_ERROR.VERIFY_GIT_FAILED, `${CLI_NAME}: trusted automation: cannot read ${file} at ${commit.slice(0, 12)}: ${e.message.split("\n")[0] ?? ""}`, { exitCode: EXIT_CODE.FAILURE }),
      ),
    ),
  );
}

function parseYamlOrNull(text: string): unknown {
  try {
    return YAML.parse(text) as unknown;
  } catch {
    return null;
  }
}

interface StructuralContext {
  mode: "commit" | "range";
  baseSha: string | null;
  headSha: string;
}

/** The npm lockfiles git sees changed, and their added plus deleted lines, for a commit or a range. */
const LOCKFILE_PATHSPEC = [":(glob)**/package-lock.json", ":(glob)**/npm-shrinkwrap.json"];

function changeArgs(ctx: StructuralContext, ...what: string[]): string[] {
  return ctx.mode === "commit"
    ? ["show", ...what, "--format=", ctx.headSha, "--", ...LOCKFILE_PATHSPEC]
    : ["diff", ...what, `${ctx.baseSha ?? ""}...${ctx.headSha}`, "--", ...LOCKFILE_PATHSPEC];
}

function parseJsonOrNull(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

/**
 * `dependency_update` (ADR-0057): every enforced file and every npm lockfile the change touches is a dependency file,
 * existed before and after, and changed only as a bump (manifest) or a registry update (lockfile).
 */
function dependencyUpdateProblem(root: string, rule: TrustedAutomationRule, files: readonly string[], ctx: StructuralContext): Trust<string | null> {
  return Effect.gen(function* () {
  const before = ctx.mode === "commit" ? `${ctx.headSha}^` : (ctx.baseSha ?? "");
  for (const file of new Set([...files, ...(yield* lines(root, changeArgs(ctx, "--name-only", "-z")))])) {
    const kind = dependencyFileKind(file);
    if (!kind) return `${file} is not a package.json or an npm lockfile`;
    const b = yield* blobAt(root, before, file);
    const a = yield* blobAt(root, ctx.headSha, file);
    if (b === null || a === null) return `${file} was ${b === null ? "added" : "deleted"}`;
    const bd = parseJsonOrNull(b);
    const ad = parseJsonOrNull(a);
    if (bd === null || ad === null) return `${file} is not valid JSON`;
    const problem = kind === "manifest" ? manifestUpdateProblem(bd, ad) : lockfileUpdateProblem(bd, ad, rule.allowedRegistries);
    if (problem) return `${file}: ${problem}`;
  }
  return null;
  });
}

type Judgment = { ok: boolean; reason: string };

/** One rule's structural judgment (ADR-0057), read through git. */
function judgeRule(root: string, manifest: Manifest, files: readonly string[], ctx: StructuralContext, rule: TrustedAutomationRule): Trust<Judgment> {
  return Effect.gen(function* () {
    if (rule.structuralKind === "dependency_update") {
      const problem = yield* dependencyUpdateProblem(root, rule, files, ctx);
      return problem ? { ok: false, reason: `rule ${rule.id}: not a dependency update (${problem})` } : { ok: true, reason: "" };
    }
    if (rule.structuralKind === "bounded_content") {
      const perimeter = yield* perimeterLawFor(root, manifest);
      if (perimeter.error !== null) return { ok: false, reason: `rule ${rule.id}: ${perimeter.error}` };
      const hardDeny = substrateHardDenyLaw(perimeter.law);
      const denied = files.find((f) => isSubstrateHardDeniedPath(f, hardDeny));
      return denied ? { ok: false, reason: `rule ${rule.id}: substrate hard-deny path not allowed (${denied})` } : { ok: true, reason: "" };
    }
    for (const file of files) {
      const before = yield* blobAt(root, ctx.mode === "commit" ? `${ctx.headSha}^` : (ctx.baseSha ?? ""), file);
      const after = yield* blobAt(root, ctx.headSha, file);
      if (after === null || !/\.ya?ml$/i.test(file)) return { ok: false, reason: `rule ${rule.id}: not a version pin in a workflow file (${file})` };
      if (before === null) return { ok: false, reason: `rule ${rule.id}: new file not allowed (${file})` };
      const beforeDoc = parseYamlOrNull(before);
      const afterDoc = parseYamlOrNull(after);
      if (beforeDoc === null || afterDoc === null || !workflowVersionPinOnly(beforeDoc, afterDoc)) {
        return { ok: false, reason: `rule ${rule.id}: structural change outside workflow_version_pin (${file})` };
      }
    }
    return { ok: true, reason: "" };
  });
}

/**
 * The core evaluator asks the structural judge synchronously, rule by rule. The judgments of the rules covering the
 * actor (the only ones it asks) are read first; a failed read is kept with its rule and raised only when the evaluator
 * asks for that rule, so a rule it never consults cannot fail the verdict (MSN-0462).
 */
function evaluateWithJudge(
  root: string,
  manifest: Manifest,
  rules: readonly TrustedAutomationRule[],
  change: Omit<Parameters<typeof evaluateTrustedAutomation>[1], "structural">,
  ctx: StructuralContext,
  fallbackReason: string,
): Trust<TrustedAutomationVerdict> {
  return Effect.gen(function* () {
    const judged = new Map<TrustedAutomationRule, { judgment: Judgment } | { failure: Refusal | FsError }>();
    for (const rule of rulesForActor(rules, change.actorEmail)) {
      // eslint-disable-next-line no-restricted-syntax -- refusal-ok: the failure is kept and raised when the evaluator consults the rule
      const r = yield* Effect.result(judgeRule(root, manifest, change.files, ctx, rule));
      judged.set(rule, r._tag === "Success" ? { judgment: r.success } : { failure: r.failure });
    }
    let raised: Refusal | FsError | null = null;
    const structural = (rule: TrustedAutomationRule): Judgment => {
      const j = judged.get(rule);
      if (!j) return { ok: false, reason: `rule ${rule.id}: not judged` };
      if ("judgment" in j) return j.judgment;
      raised = j.failure;
      throw j.failure;
    };
    return yield* Effect.suspend((): Effect.Effect<TrustedAutomationVerdict, Refusal | FsError> => {
      try {
        return Effect.succeed(evaluateTrustedAutomation(rules, { ...change, structural }, fallbackReason));
      } catch (e) {
        return raised !== null && e === raised ? Effect.fail(raised) : Effect.die(e);
      }
    });
  });
}

/** Is this one commit eligible to pass the MSN subject check without a mission? */
export function evaluateTrustedAutomationCommit(root: string, manifest: Manifest, sha: string, baseSha: string): Trust<TrustedAutomationVerdict> {
  return Effect.gen(function* () {
    // sha^ does not exist, so there is no policy to read either; a failed read refuses (MSN-0393)
    if ((yield* gitOutput(root, ["rev-list", "--parents", "-n1", sha])).trim().split(/\s+/).length === 1) return { eligible: false, reason: yield* noParentReason(root, sha) } satisfies TrustedAutomationVerdict;
    const rules = yield* loadTrustedAutomationRules(root, baseSha);
    if (rules.length === 0) return { eligible: false, reason: "no trusted_automation policy configured" } satisfies TrustedAutomationVerdict;
    const enforced = yield* manifestMsnEnforcedLaw(root, manifest);
    const files = (yield* commitChangedFiles(root, sha)).filter((f) => isMsnEnforcedPath(f, enforced));
    if (files.length === 0) return { eligible: false, reason: "commit does not touch MSN-enforced paths" } satisfies TrustedAutomationVerdict;
    const actorEmail = yield* commitAuthorEmail(root, sha);
    if (rulesForActor(rules, actorEmail).length === 0) return { eligible: false, reason: `actor ${actorEmail} not covered by trusted_automation policy` } satisfies TrustedAutomationVerdict;
    const netLoc = yield* numstat(root, ["show", "--numstat", "--no-renames", "--format=", sha]);
    const ctx: StructuralContext = { mode: "commit", baseSha: null, headSha: sha };
    const lockfileLoc = yield* numstat(root, changeArgs(ctx, "--numstat"));
    return yield* evaluateWithJudge(root, manifest, rules, { files, actorEmail, netLoc, lockfileLoc }, ctx, `commit ${sha} failed trusted_automation policy checks`);
  });
}

/** Is this PR range eligible to pass without a mission file? */
export function evaluateTrustedAutomationRange(root: string, manifest: Manifest, baseSha: string, headSha: string): Trust<TrustedAutomationVerdict> {
  return Effect.gen(function* () {
    const rules = yield* loadTrustedAutomationRules(root, baseSha);
    if (rules.length === 0) return { eligible: false, reason: "no trusted_automation policy configured" } satisfies TrustedAutomationVerdict;
    const enforcedLaw = yield* manifestMsnEnforcedLaw(root, manifest);
    const enforced = (yield* lines(root, ["diff", "--name-only", "-z", "--no-renames", `${baseSha}...${headSha}`])).filter((f) => isMsnEnforcedPath(f, enforcedLaw));
    if (enforced.length === 0) return { eligible: false, reason: "range does not touch MSN-enforced paths" } satisfies TrustedAutomationVerdict;
    const commits = yield* lines(root, ["rev-list", "--no-merges", `${baseSha}..${headSha}`]);
    let actorEmail = ""; // the author of the oldest commit on an enforced path, not of an unrelated one
    let shared = rules; // the rules that cover every such author: one rule judges the whole range
    for (const commit of commits) {
      if (!(yield* commitChangedFiles(root, commit)).some((f) => isMsnEnforcedPath(f, enforcedLaw))) continue;
      const actor = (actorEmail = yield* commitAuthorEmail(root, commit));
      if (rulesForActor(rules, actor).length === 0) {
        return { eligible: false, reason: `commit ${commit.slice(0, 7)}: actor ${actor} not covered by trusted_automation policy` } satisfies TrustedAutomationVerdict;
      }
      shared = rulesForActor(shared, actor);
      if (shared.length === 0) return { eligible: false, reason: `commit ${commit.slice(0, 7)}: no trusted_automation rule covers ${actor} and the other authors of this range` } satisfies TrustedAutomationVerdict;
    }
    const netLoc = yield* numstat(root, ["diff", "--numstat", "--no-renames", `${baseSha}...${headSha}`]);
    const ctx: StructuralContext = { mode: "range", baseSha, headSha };
    const lockfileLoc = yield* numstat(root, changeArgs(ctx, "--numstat"));
    return yield* evaluateWithJudge(root, manifest, shared, { files: enforced, actorEmail, netLoc, lockfileLoc }, ctx, "PR diff failed trusted_automation policy checks");
  });
}
