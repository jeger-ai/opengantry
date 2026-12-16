/**
 * CI checks (ADR-0052 step 5b, ported from scripts/validate-gxt.sh and scripts/verify-pr-missions.sh): path-scoped
 * `[MSN]` commit subjects with gxt-bypass notes and trusted automation, the mission requirement over a PR range, and
 * the upgrade staging guard. `gantry ci` presents them; CI and the dev gate call `gantry ci`.
 */
import { bypassNoteVerdict, isMsnEnforcedPath, msnEnforcedLaw } from "#core/trusted-automation.js";
import { REL_PLANNER_SIGNING_PUB } from "#core/constants.js";
import { GXT_BYPASS_NOTES_REF } from "./break-glass.js";
import { gitOutput, gitRunOk } from "#git/git.js";
import { discoverChangedMissions, integrationDefault, ownRange } from "./mission-changed.js";
import { evaluateTrustedAutomationCommit, evaluateTrustedAutomationRange, manifestMsnEnforcedPrefixes } from "./trusted-automation.js";
import type { Manifest } from "#core/manifest.js";

export interface CiCheckResult {
  ok: boolean;
  /** Human lines in order; failures are also in `failures`. */
  lines: string[];
  failures: string[];
}

/** A git listing the check relies on; a failed or cut-short read throws, never "no commits" (MSN-0389). */
function lines(root: string, args: string[]): string[] {
  return gitOutput(root, args).split("\n").map((l) => l.trim()).filter(Boolean);
}

export function resolveSha(root: string, ref: string): string | null {
  const r = gitRunOk(root, ["rev-parse", "--verify", `${ref}^{commit}`]);
  return r.ok && r.stdout.trim() ? r.stdout.trim() : null;
}

/** The commit's gxt-bypass note judged against the base commit's Planner keys (MSN-0385); null when it has none. */
function bypassNote(root: string, sha: string, allowedSigners: string | null): ReturnType<typeof bypassNoteVerdict> | null {
  const r = gitRunOk(root, ["notes", `--ref=${GXT_BYPASS_NOTES_REF}`, "show", sha]);
  return r.ok ? bypassNoteVerdict(r.stdout, sha, allowedSigners) : null;
}

const MSN_SUBJECT_RE = /^\[MSN-\d{4}\]/;

/** Every non-merge commit in base..head that touches an MSN-enforced path needs an [MSN] subject, a bypass note or a trusted-automation verdict. */
export function checkMsnRange(root: string, manifest: Manifest, baseSha: string, headSha: string): CiCheckResult {
  const enforced = msnEnforcedLaw(manifestMsnEnforcedPrefixes(manifest));
  const out: string[] = [];
  // The Planner keys a bypass note must be signed with come from the base, never from the range under check.
  const signers = gitRunOk(root, ["cat-file", "blob", `${baseSha}:${REL_PLANNER_SIGNING_PUB}`]);
  for (const commit of lines(root, ["rev-list", "--no-merges", `${baseSha}..${headSha}`])) {
    const touched = lines(root, ["diff-tree", "--root", "--no-commit-id", "--name-only", "-r", commit]);
    if (!touched.some((f) => isMsnEnforcedPath(f, enforced))) continue;
    const subject = gitRunOk(root, ["log", "-1", "--format=%s", commit]).stdout.trim();
    if (MSN_SUBJECT_RE.test(subject)) continue;
    const note = bypassNote(root, commit, signers.ok ? signers.stdout : null);
    if (note?.ok) continue;
    const verdict = evaluateTrustedAutomationCommit(root, manifest, commit);
    if (verdict.eligible) {
      out.push(verdict.reason);
      continue;
    }
    const failure = [
      `MSN check FAILED: commit ${commit} touches MSN-enforced paths but subject does not start with [MSN-NNNN] and has no valid gxt-bypass git note`,
      `  subject: ${subject}`,
      ...(note ? [`  gxt-bypass note: ${note.why}`] : []),
      `  trusted automation: ${verdict.reason}`,
      `  hint: run gantry verify --break-glass --reason "..." with GANTRY_BYPASS_SECRET and a Planner SSH signing key, push refs/notes/gxt-bypass`,
      "  touched paths (sample):",
      ...touched.slice(0, 20).map((p) => `    ${p}`),
    ].join("\n");
    return { ok: false, lines: [...out, failure], failures: [failure] };
  }
  out.push("MSN commit subjects OK (path-scoped: substrate + MANIFEST tmvc_roots)");
  return { ok: true, lines: out, failures: [] };
}

/** `.gitagent/.upgrade-tmp/` is gitignored staging; tracked files there are a mistake. */
export function checkUpgradeTmp(root: string): CiCheckResult {
  const tracked = lines(root, ["ls-files", ".gitagent/.upgrade-tmp"]);
  if (tracked.length > 0) {
    const failure = `upgrade-tmp check FAILED: tracked files under .gitagent/.upgrade-tmp/ (must be gitignored staging only)\n${tracked.join("\n")}`;
    return { ok: false, lines: [failure], failures: [failure] };
  }
  return { ok: true, lines: ["upgrade-tmp OK (no tracked staging files)"], failures: [] };
}

/**
 * The range's own merges into an integration branch other than the default one (a sync of main or a merge of release/5.0
 * into a mission branch, MSN-0432): a line per merge naming the files where it differs from git's automatic merge of its
 * parents and the files where git's own merge conflicted, for the reviewer. `pure`: the range has no other commit of
 * its own and every merge was compared; one that was not needs a mission. Null when there is no remote-tracking default
 * branch, the base is already on it (a range into main), or no own merge.
 */
function syncMerges(root: string, baseSha: string, headSha: string): { pure: boolean; report: string[] } | null {
  const defaultSha = integrationDefault(root, baseSha);
  if (!defaultSha) return null;
  const own = ownRange(baseSha, headSha, defaultSha);
  const merges = lines(root, ["rev-list", "--merges", ...own]);
  if (merges.length === 0) return null;
  let compared = true;
  const report = merges.map((merge) => {
    const parents = lines(root, ["rev-list", "--parents", "-n", "1", merge])[0]!.split(" ").slice(1);
    const short = merge.slice(0, 12);
    const unknown = (why: string) => {
      compared = false;
      return `  merge ${short} ${why}; not compared, so the range needs a mission`;
    };
    if (parents.length !== 2) return unknown(`has ${parents.length} parents`);
    const auto = gitRunOk(root, ["merge-tree", "--write-tree", "--no-messages", "--name-only", parents[0]!, parents[1]!]);
    const [tree = "", ...conflicted] = auto.stdout.split("\n").map((l) => l.trim()).filter(Boolean);
    if (!/^[0-9a-f]{40,64}$/.test(tree)) return unknown("could not be recomputed by git");
    const differ = lines(root, ["diff-tree", "-r", "--name-only", "--no-renames", tree, merge]);
    const conflicts = auto.ok ? "" : `; git's merge conflicted in: ${conflicted.join(", ") || "(paths not listed)"}`;
    return differ.length === 0
      ? `  merge ${short} equals git's automatic merge of its parents${conflicts}`
      : `  merge ${short} differs from git's automatic merge in: ${differ.join(", ")}${conflicts}`;
  });
  return { pure: compared && lines(root, ["rev-list", "--no-merges", ...own]).length === 0, report };
}

type RangeVerdict =
  | { kind: "verify"; missions: string[] }
  | { kind: "none"; message: string }
  | { kind: "trusted"; message: string }
  | { kind: "fail"; message: string };
/** `report`: the range's own merges into an integration branch, whatever the verdict (MSN-0432). */
type MissionRangeOutcome = RangeVerdict & { report?: string[] };

/** Which missions a PR range must verify in full, or why none is needed, or why the range fails. */
export function missionsForRange(root: string, manifest: Manifest, baseSha: string, headSha: string): MissionRangeOutcome {
  const sync = syncMerges(root, baseSha, headSha);
  const verdict = rangeVerdict(root, manifest, baseSha, headSha, sync?.pure === true);
  return sync ? { ...verdict, report: sync.report } : verdict;
}

function rangeVerdict(root: string, manifest: Manifest, baseSha: string, headSha: string, pureSync: boolean): RangeVerdict {
  const enforced = msnEnforcedLaw(manifestMsnEnforcedPrefixes(manifest));
  const diff = lines(root, ["diff", "--name-only", "--diff-filter=ACMRT", `${baseSha}...${headSha}`]);
  const needsMission = diff.some((f) => isMsnEnforcedPath(f, enforced));
  const changed = discoverChangedMissions(root, { baseRef: baseSha, headRef: headSha });
  if (pureSync && changed.kind === "ok" && changed.missions.length === 0) {
    return { kind: "none", message: "sync range: every commit not on the default branch is a merge; the commits it brings were verified there (MSN-0432)" };
  }
  if (changed.kind === "contamination") {
    return { kind: "fail", message: `mission contamination: this range carries commits from ${changed.uniqueMsns.map((m) => `[${m}]`).join(", ")}; rebase onto the integration branch` };
  }
  if (changed.kind === "purity_mismatch") {
    return { kind: "fail", message: `changed mission files do not match the range's MSN [${changed.purityMsn}]: ${changed.missions.join(", ")}` };
  }
  if (changed.missions.length > 0) return { kind: "verify", missions: changed.missions };
  if (!needsMission) return { kind: "none", message: `no changed mission files (${baseSha}...${headSha})` };
  const verdict = evaluateTrustedAutomationRange(root, manifest, baseSha, headSha);
  if (verdict.eligible) return { kind: "trusted", message: `${verdict.reason}\ntrusted automation policy satisfied — mission file not required` };
  return {
    kind: "fail",
    message: [
      "diff touches MSN-enforced paths but no mission file under .gitagent/missions/",
      `  trusted automation: ${verdict.reason}`,
      '  Fix: gantry legislate "<intent>" --msn MSN-NNNN --skill-key gantry && include mission YAML in this PR',
      "  Or: declare eligible automation in .gitagent/config.yaml trusted_automation (fail-closed by default)",
    ].join("\n"),
  };
}
