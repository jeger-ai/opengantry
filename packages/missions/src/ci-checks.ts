/**
 * CI checks (ADR-0052 step 5b, ported from scripts/validate-gxt.sh and scripts/verify-pr-missions.sh): path-scoped
 * `[MSN]` commit subjects with gxt-bypass notes and trusted automation, the mission requirement over a PR range, and
 * the upgrade staging guard. `gantry ci` presents them; CI and the dev gate call `gantry ci`.
 */
import { bypassNoteVerdict, isMsnEnforcedPath } from "#core/trusted-automation.js";
import { REL_PLANNER_SIGNING_PUB } from "#core/constants.js";
import { GXT_BYPASS_NOTES_REF } from "./break-glass.js";
import { Effect } from "effect";
import type { Refusal } from "#core/refusal.js";
import type { FsError, FsService, GitService } from "#git/services.js";
import { gitOutput, gitRunOk } from "./git-io.js";
import { discoverChangedMissions, integrationDefault, ownRange, releaseProblems } from "./mission-changed.js";
import { compareMerge, type ReleaseRange } from "./release-range.js";
import { evaluateTrustedAutomationCommit, evaluateTrustedAutomationRange, manifestMsnEnforcedLaw, zoneNotes } from "./trusted-automation.js";
import type { Manifest } from "#core/manifest.js";

export interface CiCheckResult {
  ok: boolean;
  /** Human lines in order; failures are also in `failures`. */
  lines: string[];
  failures: string[];
}

/** The CI checks' reads (MSN-0462): a failed git read refuses GXT_VERIFY_GIT_FAILED at exit 1, as `gantry ci` gave. */
type Ci<A> = Effect.Effect<A, Refusal | FsError, GitService | FsService>;

/** A git listing the check relies on; a failed or cut-short read refuses, never "no commits" (MSN-0389). */
function lines(root: string, args: string[]): Ci<string[]> {
  return Effect.map(gitOutput(root, args), (out) => (args.includes("-z") ? out.split("\0") : out.split("\n").map((l) => l.trim())).filter(Boolean));
}

/** The commit's gxt-bypass note judged against the base commit's Planner keys (MSN-0385); null when it has none. */
function bypassNote(root: string, sha: string, allowedSigners: string | null): Effect.Effect<ReturnType<typeof bypassNoteVerdict> | null, never, GitService> {
  return Effect.map(gitRunOk(root, ["notes", `--ref=${GXT_BYPASS_NOTES_REF}`, "show", sha]), (r) => (r.ok ? bypassNoteVerdict(r.stdout, sha, allowedSigners) : null));
}

const MSN_SUBJECT_RE = /^\[MSN-\d{4}\]/;

/** Every non-merge commit in base..head that touches an MSN-enforced path needs an [MSN] subject, a bypass note or a trusted-automation verdict. */
export function checkMsnRange(root: string, manifest: Manifest, baseSha: string, headSha: string): Ci<CiCheckResult> {
  return Effect.gen(function* () {
    const enforced = yield* manifestMsnEnforcedLaw(root, manifest);
    const out: string[] = [];
    // The Planner keys a bypass note must be signed with come from the base, never from the range under check.
    const signers = yield* gitRunOk(root, ["cat-file", "blob", `${baseSha}:${REL_PLANNER_SIGNING_PUB}`]);
    // Where a shallow clone cuts the range, its last commit has no parent: what lies behind it would go unjudged.
    const shallow = (yield* lines(root, ["rev-parse", "--is-shallow-repository"]))[0] === "true";
    const cut = shallow ? (yield* lines(root, ["rev-list", "--max-parents=0", `${baseSha}..${headSha}`]))[0] : undefined;
    if (cut !== undefined) {
      const failure = `MSN check FAILED: this shallow clone ends inside the range, at ${cut}; the commits behind it cannot be judged\n  hint: fetch the whole range (git fetch --unshallow, or fetch-depth: 0 for actions/checkout)`;
      return { ok: false, lines: [failure], failures: [failure] };
    }
    for (const commit of yield* lines(root, ["rev-list", "--no-merges", `${baseSha}..${headSha}`])) {
      const touched = yield* lines(root, ["diff-tree", "--root", "--no-commit-id", "--name-only", "-z", "-r", commit]);
      if (!touched.some((f) => isMsnEnforcedPath(f, enforced))) continue;
      const subject = (yield* gitRunOk(root, ["log", "-1", "--format=%s", commit])).stdout.trim();
      if (MSN_SUBJECT_RE.test(subject)) continue;
      const note = yield* bypassNote(root, commit, signers.ok ? signers.stdout : null);
      if (note?.ok) continue;
      const verdict = yield* evaluateTrustedAutomationCommit(root, manifest, commit, baseSha);
      if (verdict.eligible) {
        out.push(verdict.reason);
        continue;
      }
      const failure = [
        `MSN check FAILED: commit ${commit} touches MSN-enforced paths but subject does not start with [MSN-NNNN] and has no valid gxt-bypass git note`,
        `  subject: ${subject}`,
        ...zoneNotes(manifest, touched),
        ...(note ? [`  gxt-bypass note: ${note.why}`] : []),
        `  trusted automation: ${verdict.reason}`,
        `  hint: run gantry verify --break-glass --reason "..." with GANTRY_BYPASS_SECRET and a Planner SSH signing key, push refs/notes/gxt-bypass`,
        "  touched paths (sample):",
        ...touched.slice(0, 20).map((p) => `    ${p}`),
      ].join("\n");
      return { ok: false, lines: [...out, failure], failures: [failure] };
    }
    out.push("MSN commit subjects OK (path-scoped: substrate + MANIFEST tmvc_roots and forbidden_zones)");
    return { ok: true, lines: out, failures: [] };
  });
}

/** `.gitagent/.upgrade-tmp/` is gitignored staging; tracked files there are a mistake. */
export function checkUpgradeTmp(root: string): Ci<CiCheckResult> {
  return Effect.map(lines(root, ["ls-files", ".gitagent/.upgrade-tmp"]), (tracked) => {
    if (tracked.length > 0) {
      const failure = `upgrade-tmp check FAILED: tracked files under .gitagent/.upgrade-tmp/ (must be gitignored staging only)\n${tracked.join("\n")}`;
      return { ok: false, lines: [failure], failures: [failure] };
    }
    return { ok: true, lines: ["upgrade-tmp OK (no tracked staging files)"], failures: [] };
  });
}

/**
 * The range's own merges into an integration branch other than the default one (a sync of main or a merge of release/5.0
 * into a mission branch, MSN-0432): a line per merge naming the files where it differs from git's automatic merge of its
 * parents and the files where git's own merge conflicted, for the reviewer. `pure`: the range has no other commit of
 * its own and every merge was compared; one that was not needs a mission. Null when there is no remote-tracking default
 * branch, the base is already on it (a range into main), or no own merge.
 */
function syncMerges(root: string, baseSha: string, headSha: string): Ci<{ pure: boolean; report: string[] } | null> {
  return Effect.gen(function* () {
    const defaultSha = yield* integrationDefault(root, baseSha);
    if (!defaultSha) return null;
    const own = ownRange(baseSha, headSha, defaultSha);
    const merges = yield* lines(root, ["rev-list", "--merges", ...own]);
    if (merges.length === 0) return null;
    let compared = true;
    const report: string[] = [];
    for (const merge of merges) {
      const m = yield* compareMerge(root, merge);
      compared &&= m.compared;
      report.push(m.compared ? m.line : `${m.line}, so the range needs a mission`);
    }
    return { pure: compared && (yield* lines(root, ["rev-list", "--no-merges", ...own])).length === 0, report };
  });
}

type RangeVerdict =
  | { kind: "verify"; missions: string[]; release?: string }
  | { kind: "none"; message: string }
  | { kind: "trusted"; message: string }
  | { kind: "fail"; message: string };
/** `report`: the range's own merges into an integration branch, whatever the verdict (MSN-0432). */
type MissionRangeOutcome = RangeVerdict & { report?: string[] };

/** Which missions a PR range must verify in full, or why none is needed, or why the range fails. */
export function missionsForRange(root: string, manifest: Manifest, baseSha: string, headSha: string): Ci<MissionRangeOutcome> {
  return Effect.gen(function* () {
    const sync = yield* syncMerges(root, baseSha, headSha);
    const verdict = yield* rangeVerdict(root, manifest, baseSha, headSha, sync?.pure === true);
    return sync ? { ...verdict, report: sync.report } : verdict;
  });
}

function releaseSummary(r: ReleaseRange): string {
  const syncs = r.merges - r.carried;
  const summary = `${r.branch}: ${r.merges} merges, ${r.carried} with one stamped mission and its passing run record${syncs > 0 ? `, ${syncs} without a mission` : ""}; the newest mission is verified in full`;
  const edited = r.edited.length === 0 ? [] : ["  not merged by git alone, so review them; a run record covers at most their result, not how they were merged:", ...r.edited];
  return [summary, ...edited, ...r.warnings.map((w) => `  ${w}`)].join("\n");
}

function rangeVerdict(root: string, manifest: Manifest, baseSha: string, headSha: string, pureSync: boolean): Ci<RangeVerdict> {
  return Effect.gen(function* () {
    const forks = (yield* gitRunOk(root, ["merge-base", "--all", baseSha, headSha])).stdout.split("\n").filter(Boolean).length;
    if (forks > 1) return { kind: "fail", message: `the base and the head have ${String(forks)} merge bases, so the change cannot be told apart; merge the base branch into this branch first` } satisfies RangeVerdict;
    const enforced = yield* manifestMsnEnforcedLaw(root, manifest);
    const diff = yield* lines(root, ["diff", "--name-only", "-z", "--no-renames", `${baseSha}...${headSha}`]);
    const needsMission = diff.some((f) => isMsnEnforcedPath(f, enforced));
    const changed = yield* discoverChangedMissions(root, { baseRef: baseSha, headRef: headSha });
    if (pureSync && changed.kind === "ok" && changed.missions.length === 0) {
      return { kind: "none", message: "sync range: every commit not on the default branch is a merge; the commits it brings were verified there (MSN-0432)" } satisfies RangeVerdict;
    }
    if (changed.kind === "contamination") {
      return { kind: "fail", message: `mission contamination: this range carries commits from ${changed.uniqueMsns.map((m) => `[${m}]`).join(", ")}; rebase onto the integration branch${releaseProblems(changed.release)}` } satisfies RangeVerdict;
    }
    if (changed.kind === "purity_mismatch") {
      return { kind: "fail", message: `changed mission files do not match the range's MSN [${changed.purityMsn}]: ${changed.missions.join(", ")}` } satisfies RangeVerdict;
    }
    if (changed.missions.length > 0) {
      const { release } = changed;
      return {
        kind: "verify",
        missions: changed.missions,
        ...(release ? { release: releaseSummary(release) } : {}),
      } satisfies RangeVerdict;
    }
    if (!needsMission) return { kind: "none", message: `no changed mission files (${baseSha}...${headSha})` } satisfies RangeVerdict;
    const verdict = yield* evaluateTrustedAutomationRange(root, manifest, baseSha, headSha);
    if (verdict.eligible) return { kind: "trusted", message: `${verdict.reason}\ntrusted automation policy satisfied — mission file not required` } satisfies RangeVerdict;
    const landed = changed.purityMsn ? yield* lines(root, ["ls-tree", "--name-only", headSha, "--", ".gitagent/missions/"]) : [];
    const plan = landed.find((f) => f.startsWith(`.gitagent/missions/${changed.purityMsn ?? ""}.`));
    if (plan) return { kind: "fail", message: `${plan} is on the base already, and an approval covers one pull request: have the Planner change it (a comment line is enough) and commit it in this one` } satisfies RangeVerdict;
    return {
      kind: "fail",
      message: [
        "diff touches MSN-enforced paths but no mission file under .gitagent/missions/",
        ...zoneNotes(manifest, diff),
        `  trusted automation: ${verdict.reason}`,
        '  Fix: gantry legislate "<intent>" --msn MSN-NNNN --skill-key <a skill that may change them> && include mission YAML in this PR',
        "  Or: declare eligible automation in .gitagent/config.yaml trusted_automation (fail-closed by default)",
      ].join("\n"),
    } satisfies RangeVerdict;
  });
}
