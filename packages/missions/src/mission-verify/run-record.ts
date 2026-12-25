/**
 * Run-record phase (ADR-0052 A4, A5; RULES §3). A mission without trace rows is judged by `.gitagent/runs/<MSN>.json`,
 * which `gantry verify --record` writes after a full pass on a clean, committed tree. This loader supplies the git facts;
 * the judgement is `evaluateRunRecord` in core.
 */
// MSN-0451 (#400 S3.3a): the run record over GitService, FsService and Clock. A dirty tree or a missing HEAD refuses
// GXT_INVALID_ARGUMENT (exit 2); an admission state that cannot be read or a damaged journal refuses
// GXT_ADMISSION_JOURNAL_INVALID. Only a missing path is absent.
import path from "node:path";
import { Clock, Effect } from "effect";
import { canonicalJson, sha256Hex } from "#core/canonical-json.js";
import { GXT_ERROR } from "#core/error-codes.js";
import { EXIT_CODE } from "#core/exit-codes.js";
import { refusal } from "#core/refusal.js";
import { REL_RUNS_DIR } from "#core/constants.js";
import { evaluateRunRecord, RUN_RECORD_SCHEMA, type RunRecord, type RunRecordAdmissionJournal, type RunRecordFinding } from "#core/run-record.js";
import { ADMISSION_JOURNAL_GENESIS } from "#core/admission-journal.js";
import { ADMISSION_JOURNAL_REL, readAdmissionJournalFile } from "../admission/journal-file.js";
import { BrokerSetupError, brokerStateDir } from "../admission/serve.js";
import { FsService, type GitService } from "#git/services.js";
import { resolveEffectiveScopeForMission } from "../contract/effective-scope.js";
import { formatRepoRelative } from "#core/posix-path.js";
import { gitRun, revParse } from "../git-io.js";
import { discoverChangedMissions } from "../mission-changed.js";
import { errnoOf, type MissionVerifyEnv, type MissionVerifyRefusal, present } from "./io.js";
import type { RunRecordFailure } from "./failure.js";
import type { PhaseContext } from "./phase-steps.js";

/** `notes`: labels a passing result must show, such as an admission journal anchor not verified here. */
type RunRecordPhaseOutcome = { kind: "ok"; recordPath: string; notes: string[] } | { kind: "fail"; failure: RunRecordFailure };

export function runRecordRelPath(msnId: string): string {
  return `${REL_RUNS_DIR}/${msnId}.json`;
}

/** What belongs to every mission besides its work (MSN-0512): its own file, sealed by the stamp, and its run record. */
export const missionOwnPaths = (missionRel: string, msnId: string): string[] => [missionRel, runRecordRelPath(msnId)];

/** The mission's committed run record, or null when it has none; an unreadable or unparseable record reads as an invalid one. */
export function missionRunRecord(root: string, msnId: string | null): Effect.Effect<RunRecord | null, never, FsService> {
  return msnId === null ? Effect.succeed(null) : readRunRecord(root, runRecordRelPath(msnId));
}

const INVALID_RECORD = { schema: "invalid" } as unknown as RunRecord;

function readRunRecord(root: string, rel: string): Effect.Effect<RunRecord | null, never, FsService> {
  return Effect.flatMap(Effect.service(FsService), (fs) => fs.readText(path.join(root, rel))).pipe(
    Effect.map((text) => {
      try {
        return JSON.parse(text) as RunRecord;
      } catch {
        return INVALID_RECORD;
      }
    }),
    // eslint-disable-next-line no-restricted-syntax -- refusal-ok: a missing record is none and an unreadable one is invalid, as in 4.x
    Effect.catchTag("NotFound", () => Effect.succeed(null)),
    // eslint-disable-next-line no-restricted-syntax -- refusal-ok: a record that cannot be read is judged invalid, as the caught read was in 4.x
    Effect.catchTags({ TransientIo: () => Effect.succeed(INVALID_RECORD), FsFailed: () => Effect.succeed(INVALID_RECORD) }),
  );
}

/** The law the checks enforced: scope, gate and the sealed contract. A change to any of it invalidates the record. */
function missionLawSha256(ctx: PhaseContext): Effect.Effect<string, MissionVerifyRefusal, FsService> {
  return Effect.map(resolveEffectiveScopeForMission(ctx.root, ctx.manifest, ctx.mission), (scope) =>
    sha256Hex(
      canonicalJson({
        tmvc_roots: scope.tmvcRoots,
        forbidden_zones: scope.forbiddenZones,
        gate_command: ctx.mission.gate?.command ?? null,
        gate_success_substring: ctx.mission.gate?.successSubstring ?? null,
        gate_adapter: ctx.mission.gate?.adapter ?? null,
        contract_sha256: ctx.mission.contractSha256,
      }),
    ),
  );
}

function headIsAncestor(root: string, head: string): Effect.Effect<boolean, never, GitService> {
  return Effect.map(gitRun(root, ["merge-base", "--is-ancestor", head, "HEAD"]), (r) => r.ok);
}

/** Working-tree and committed changes under the mission's roots since the record head, the record itself excluded. */
function changedSinceHead(ctx: PhaseContext, head: string, recordRel: string): Effect.Effect<string[], MissionVerifyRefusal, GitService | FsService> {
  return Effect.gen(function* () {
    const scope = yield* resolveEffectiveScopeForMission(ctx.root, ctx.manifest, ctx.mission);
    const roots = scope.tmvcRoots.map((r) => r.trim()).filter((r) => r.length > 0);
    const { baseRef } = ctx.options;
    const names = (...from: string[]) => gitRun(ctx.root, ["diff", "--name-only", "-z", ...from, "--", ...roots]);
    const diff = yield* names(head);
    if (!diff.ok) return [`(git diff failed: ${diff.stderr.trim() || "git diff failed"})`];
    const changed = diff.stdout.split("\0").filter((p) => p.length > 0 && p !== recordRel);
    if (changed.length === 0 || baseRef === undefined) return changed;
    // The newest mission of a release range that passes: what a sync brought and left as it is on the default branch was
    // verified there, and the gate ran on the whole tree. An edit made in the sync, or since, still counts.
    const range = yield* discoverChangedMissions(ctx.root, { baseRef });
    const own = range.kind === "ok" && range.release && range.missions.includes(formatRepoRelative(ctx.root, ctx.mission.rawPath)) ? yield* names("--merge-base", baseRef) : null;
    return own?.ok ? changed.filter((p) => own.stdout.split("\0").includes(p)) : changed;
  });
}

/** What this host shows about admission for the repository: its admission dir and journal, and a broker's state dir. */
type LocalAdmission =
  | { kind: "error"; problem: string }
  | { kind: "ok"; file: string; admissionDir: boolean; journal: boolean; brokerStateDir: string | null };

const errText = (err: unknown): string => (err as NodeJS.ErrnoException).code ?? (err instanceof Error ? err.message : String(err));

/** A check of the admission state that could not be made; `detail` is the errno code or the message, as in 4.x. */
class Unreadable {
  constructor(readonly detail: string) {}
}

/** The broker state dir `serve` would use under `env`, or null where `serve` itself refuses the location. */
function stateDirUnder(root: string, gitDir: string, env: NodeJS.ProcessEnv): Effect.Effect<string | null, Unreadable> {
  return Effect.suspend(() => {
    try {
      return Effect.succeed(brokerStateDir(root, gitDir, env));
    } catch (err) {
      return err instanceof BrokerSetupError ? Effect.succeed(null) : Effect.fail(new Unreadable(errText(err)));
    }
  });
}

/**
 * The broker state dir that shows a broker served this repository on this host, or null. Both the default
 * `~/.opengantry` and a `GANTRY_STATE_DIR` set now are checked, so an override cannot hide the default. A location
 * `serve` itself refuses (a relative or in-repository state dir) cannot have served it and is skipped; any other error
 * (EACCES) fails.
 */
function brokerServedHere(root: string, gitDir: string): Effect.Effect<string | null, Unreadable, FsService> {
  return Effect.gen(function* () {
    const envs: NodeJS.ProcessEnv[] = [{ ...process.env, GANTRY_STATE_DIR: "" }];
    if (process.env.GANTRY_STATE_DIR?.trim()) envs.push(process.env);
    for (const env of envs) {
      const dir = yield* stateDirUnder(root, gitDir, env);
      if (dir !== null && (yield* exists(dir))) return dir;
    }
    return null;
  });
}

const exists = (p: string): Effect.Effect<boolean, Unreadable, FsService> =>
  // eslint-disable-next-line no-restricted-syntax -- refusal-ok: a path that cannot be checked is the Unreadable problem localAdmission reports, as in 4.x
  Effect.mapError(present(p), (e) => new Unreadable(errnoOf(e)));

function localAdmission(root: string): Effect.Effect<LocalAdmission, never, GitService | FsService> {
  return Effect.gen(function* () {
    const top = yield* gitRun(root, ["rev-parse", "--absolute-git-dir"]);
    if (!top.ok || top.stdout.trim() === "") return { kind: "error", problem: "not a git repository" } as const;
    const file = path.join(top.stdout.trim(), ...ADMISSION_JOURNAL_REL.split("/"));
    const dir = path.dirname(file);
    const checked = Effect.gen(function* () {
      const admissionDir = yield* exists(dir);
      const journal = admissionDir && (yield* exists(file));
      return { kind: "ok", file, admissionDir, journal, brokerStateDir: yield* brokerServedHere(root, path.dirname(path.dirname(dir))) } as const;
    });
    // eslint-disable-next-line no-restricted-syntax -- refusal-ok: admission state that cannot be checked is the error kind every caller judges, as in 4.x
    return yield* Effect.catch(checked, (e: Unreadable) =>
      Effect.succeed({ kind: "error", problem: `the admission journal or the broker state for this repository cannot be checked (${e.detail}); only a missing file means absent` } as const),
    );
  });
}

const journalInvalid = (message: string, hint: string) => refusal(GXT_ERROR.ADMISSION_JOURNAL_INVALID, `gantry verify --record: ${message}`, { hint, exitCode: EXIT_CODE.FAILURE });

/**
 * The admission journal's anchor for a new run record (ADR-0063 owner decision Q6), or undefined when this host shows no
 * admission for the repository. Where an admission dir or a broker's state dir exists but nothing was journaled, the
 * anchor names zero records, so a record without an anchor always means "no admission here". A journal that does not
 * verify refuses the record: an anchor is never bound to a damaged journal.
 */
export function admissionJournalAnchorForRecord(root: string): Effect.Effect<RunRecordAdmissionJournal | undefined, MissionVerifyRefusal, GitService | FsService> {
  return Effect.gen(function* () {
    const local = yield* localAdmission(root);
    if (local.kind === "error") return yield* Effect.fail(journalInvalid(local.problem, "Fix the permissions; a run record is not written while the admission state cannot be read."));
    if (!local.journal) return local.admissionDir || local.brokerStateDir !== null ? { path: ADMISSION_JOURNAL_REL, count: 0, head_digest: ADMISSION_JOURNAL_GENESIS } : undefined;
    const read = yield* readAdmissionJournalFile(local.file);
    if (!read.exists) return { path: ADMISSION_JOURNAL_REL, count: 0, head_digest: ADMISSION_JOURNAL_GENESIS };
    if (!read.verdict.ok) {
      const v = read.verdict;
      return yield* Effect.fail(journalInvalid(`the admission journal ${local.file} does not verify (${v.problem} at record ${v.index}: ${v.detail})`, "Keep the journal for the investigation; a run record is not written over a damaged journal."));
    }
    return { path: ADMISSION_JOURNAL_REL, count: read.verdict.count, head_digest: read.verdict.headDigest };
  });
}

/** How a record's admission journal anchor was judged here. */
type AdmissionJournalCheck =
  | { status: "verified" }
  | { status: "not_verified_here"; detail: string }
  | { status: "mismatch"; problem: string };

const ANCHOR_KEYS = ["count", "head_digest", "path"];

/** The anchor's own shape, strictly: exactly `path` (the journal path), a non-negative integer `count` and a sha256 `head_digest`. */
function anchorFormatProblem(field: unknown): string | null {
  const f = field as Partial<RunRecordAdmissionJournal> | null;
  if (typeof f !== "object" || f === null || Array.isArray(f)) return "the record's admission_journal field is malformed";
  if (Object.keys(f).sort().join(",") !== ANCHOR_KEYS.join(",")) return "the record's admission_journal field is malformed (it must hold exactly path, count and head_digest)";
  if (f.path !== ADMISSION_JOURNAL_REL || !Number.isSafeInteger(f.count) || (f.count as number) < 0 || typeof f.head_digest !== "string" || !/^[0-9a-f]{64}$/.test(f.head_digest)) {
    return "the record's admission_journal field is malformed";
  }
  return null;
}

/**
 * Judge a record's admission journal anchor (ADR-0063 owner decisions Q6 and (a), 2026-11-17; PR #370 review round 2).
 * - The anchor's format is always checked strictly; a malformed one fails.
 * - Only a missing file means absent: an admission dir or state dir that cannot be read (EACCES) fails.
 * - Where the journal exists, the full chain is checked: a cut at or before the anchor, a rewrite, or a missing
 *   `journal.jsonl` in an existing admission dir fails. Records appended after the anchor are fine.
 * - Where the whole admission dir is absent (a CI clone, another machine), the chain cannot be checked: the result is
 *   `not_verified_here`, which a passing verify must show; it is never reported as verified. If this user's state dir
 *   (the default `~/.opengantry` or a `GANTRY_STATE_DIR` set now) shows a broker served this repository on this host, an
 *   absent dir is a missing journal and fails.
 * Limit: someone who deletes both the admission dir and the broker's state dirs makes a local check look like a clone;
 * that shows as `not verified here`, never as verified.
 */
export function checkAdmissionJournalAnchor(root: string, field: unknown): Effect.Effect<AdmissionJournalCheck, never, GitService | FsService> {
  const malformed = anchorFormatProblem(field);
  if (malformed !== null) return Effect.succeed({ status: "mismatch", problem: malformed });
  const f = field as RunRecordAdmissionJournal;
  return Effect.gen(function* () {
    const local = yield* localAdmission(root);
    if (local.kind === "error") return { status: "mismatch", problem: local.problem } as const;
    const admissionDir = path.dirname(local.file);
    if (!local.admissionDir) {
      // An anchor of zero records loses nothing to a missing journal; where a broker served, it is checked, not unknown.
      if (f.count === 0 && local.brokerStateDir !== null) return { status: "verified" } as const;
      if (local.brokerStateDir !== null) return { status: "mismatch", problem: `the admission dir ${admissionDir} is missing, but an admission broker served this repository on this host (${local.brokerStateDir}); the record names ${String(f.count)} records` } as const;
      return { status: "not_verified_here", detail: `the record anchors ${String(f.count)} admission journal records (head ${f.head_digest.slice(0, 12)}), but this clone has no admission dir (${admissionDir}); the anchor's format was checked, its chain was not` } as const;
    }
    // eslint-disable-next-line no-restricted-syntax -- refusal-ok: a journal that cannot be read is the mismatch this check reports, as the caught throw was in 4.x
    const result = yield* Effect.result(readAdmissionJournalFile(local.file, { count: f.count, headDigest: f.head_digest }));
    // The problem names the journal refusal's kind (io, locked), as the thrown error's code did.
    if (result._tag === "Failure") return { status: "mismatch", problem: `the journal cannot be read (${result.failure.gxtCode.replace("GXT_ADMISSION_JOURNAL_", "").toLowerCase()})` } as const;
    const read = result.success;
    if (!read.exists) return f.count === 0 ? ({ status: "verified" } as const) : ({ status: "mismatch", problem: `the journal is missing (${local.file}); the record names ${String(f.count)} records` } as const);
    return read.verdict.ok ? ({ status: "verified" } as const) : ({ status: "mismatch", problem: `${read.verdict.problem} at record ${read.verdict.index} (${read.verdict.detail})` } as const);
  });
}

/**
 * Judge a record that has no admission journal anchor (PR #370 review round 2). Records are writable outside the cage, so
 * a removed anchor must not pass cleanly: where this host shows admission for the repository (its admission dir or
 * journal, or a broker's state dir), a record without an anchor fails, since `--record` writes an anchor there (with
 * zero records when nothing was journaled). Without a recorded anchor or evidence of local admission there is nothing to check.
 */
function checkMissingAdmissionJournalAnchor(root: string): Effect.Effect<AdmissionJournalCheck | null, never, GitService | FsService> {
  return Effect.map(localAdmission(root), (local): AdmissionJournalCheck | null => {
    if (local.kind === "error") return { status: "mismatch", problem: local.problem };
    if (local.admissionDir) return { status: "mismatch", problem: `the run record has no admission_journal anchor, but the admission ${local.journal ? "journal" : "dir"} exists (${local.journal ? local.file : path.dirname(local.file)}); re-record the run` };
    if (local.brokerStateDir !== null) return { status: "mismatch", problem: `the run record has no admission_journal anchor, but an admission broker served this repository on this host (${local.brokerStateDir}); re-record the run` };
    return null;
  });
}

/** Why the record's anchor fails here, or null (verified, or not verifiable in this clone: see `checkAdmissionJournalAnchor`). */
export function admissionJournalProblem(root: string, field: unknown): Effect.Effect<string | null, never, GitService | FsService> {
  return Effect.map(checkAdmissionJournalAnchor(root, field), (check) => (check.status === "mismatch" ? check.problem : null));
}

/** The label a passing verify shows for an anchor that could not be checked here. */
export const ADMISSION_JOURNAL_NOT_VERIFIED_LABEL = "admission_journal: not verified here";

export function evaluateRunRecordPhase(ctx: PhaseContext, msnId: string): Effect.Effect<RunRecordPhaseOutcome, MissionVerifyRefusal, GitService | FsService> {
  return Effect.gen(function* () {
    const recordRel = runRecordRelPath(msnId);
    const record = yield* readRunRecord(ctx.root, recordRel);
    const missionRel = formatRepoRelative(ctx.root, ctx.mission.rawPath);
    const headKnown = typeof record?.head === "string" && (yield* revParse(ctx.root, record.head)) !== null;
    const anchor = record === null ? null : record.admission_journal !== undefined ? yield* checkAdmissionJournalAnchor(ctx.root, record.admission_journal) : yield* checkMissingAdmissionJournalAnchor(ctx.root);
    // CI judges the commit: a record that only lies in the checkout is none.
    const local = ctx.options.ci === true || ctx.options.baseRef !== undefined ? yield* gitRun(ctx.root, ["status", "--porcelain", "--ignored", "--", recordRel]) : null;
    const finding: RunRecordFinding | null = record && local && (!local.ok || local.stdout.trim() !== "") ? { kind: "missing", reason: `the run record of ${msnId} is not committed` } : evaluateRunRecord(record, {
      msnId,
      missionPath: missionRel,
      lawSha256: yield* missionLawSha256(ctx),
      headIsAncestor: headKnown && (yield* headIsAncestor(ctx.root, record!.head)),
      changedSinceHead: headKnown ? yield* changedSinceHead(ctx, record!.head, recordRel) : [],
      admissionJournalProblem: anchor?.status === "mismatch" ? anchor.problem : null,
    });
    if (!finding) return { kind: "ok", recordPath: recordRel, notes: anchor?.status === "not_verified_here" ? [`${ADMISSION_JOURNAL_NOT_VERIFIED_LABEL} (${anchor.detail})`] : [] } as const;
    return {
      kind: "fail",
      failure: {
        ok: false,
        phase: "run_record",
        message: `RUN RECORD ${finding.kind.toUpperCase()}: ${finding.reason}`,
        exitCode: 1,
        executorLogPath: ctx.executorLogPath,
        recordKind: finding.kind,
        recordReason: finding.reason,
        recordPath: recordRel,
        ...(finding.stalePaths ? { stalePaths: finding.stalePaths } : {}),
      },
    } as const;
  });
}

/** `--record` needs a clean, committed tree so the record's head names the tree the checks ran on: that HEAD, before them. */
export function assertCleanTreeForRecord(root: string, quotesLog: boolean): Effect.Effect<string | null, MissionVerifyRefusal, GitService> {
  return Effect.gen(function* () {
    const status = yield* gitRun(root, ["status", "--porcelain"]);
    // The checkout hook and `gantry runtime exec` write this log. Only a mission with trace rows quotes it.
    const dirty = status.ok ? status.stdout.split("\n").filter((l) => quotesLog || l !== "?? EXECUTOR_LOG.md").join("\n").trim() : "(git status failed)";
    if (dirty.length === 0) return yield* revParse(root, "HEAD");
    const shown = dirty.split("\n").slice(0, 5).join("\n");
    return yield* Effect.fail(
      refusal(GXT_ERROR.INVALID_ARGUMENT, `gantry verify --record needs a clean, committed working tree; commit or stash first:\n${shown}`, { exitCode: EXIT_CODE.USAGE }),
    );
  });
}

interface RunRecordGateResult {
  command: string;
  exit: number | null;
  durationMs: number;
  logText: string;
}

/** Write `.gitagent/runs/<MSN>.json` for `checked`, the HEAD the checks started on. The caller commits it. */
export function writeRunRecord(ctx: PhaseContext, msnId: string, gate: RunRecordGateResult, checked: string | null): Effect.Effect<string, MissionVerifyRefusal, MissionVerifyEnv> {
  return Effect.gen(function* () {
    const head = yield* assertCleanTreeForRecord(ctx.root, ctx.mission.traceRows.length > 0);
    if (head !== checked) return yield* Effect.fail(refusal(GXT_ERROR.INVALID_ARGUMENT, "gantry verify --record: HEAD moved while the checks ran, so nothing is recorded; run it again", { exitCode: EXIT_CODE.USAGE }));
    const tree = yield* gitRun(ctx.root, ["rev-parse", "HEAD^{tree}"]);
    if (!head || !tree.ok) return yield* Effect.fail(refusal(GXT_ERROR.INVALID_ARGUMENT, "gantry verify --record needs a commit at HEAD", { exitCode: EXIT_CODE.USAGE }));
    const record: RunRecord = {
      schema: RUN_RECORD_SCHEMA,
      kind: "verify",
      msn_id: msnId,
      mission_path: formatRepoRelative(ctx.root, ctx.mission.rawPath),
      head,
      tree: tree.stdout.trim(),
      law_sha256: yield* missionLawSha256(ctx),
      checks: [{ name: "gate", command: gate.command, exit: gate.exit, duration_ms: gate.durationMs, output_sha256: sha256Hex(gate.logText) }],
      status: "PASS",
      issued_at: new Date(yield* Clock.currentTimeMillis).toISOString(),
    };
    const anchor = yield* admissionJournalAnchorForRecord(ctx.root);
    if (anchor !== undefined) record.admission_journal = anchor;
    const rel = runRecordRelPath(msnId);
    const abs = path.join(ctx.root, rel);
    const fs = yield* FsService;
    yield* fs.makeDirectory(path.dirname(abs));
    yield* fs.writeAtomic(abs, `${JSON.stringify(record, null, 2)}\n`);
    return rel;
  });
}
