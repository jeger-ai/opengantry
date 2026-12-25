/**
 * The run record (ADR-0052 A4, A5): machine-written evidence that a mission's checks ran on a given tree. Written by
 * `gantry verify --record` after a full pass on a clean, committed head; read by every later verify. A PASS binds to
 * the record, not to a quote an agent copied. Pure: the loader supplies the git facts.
 */
import { canonicalJson, sha256Hex } from "./canonical-json.js";

export const RUN_RECORD_SCHEMA = "opengantry.run-record.v1" as const;

export interface RunRecordCheck {
  name: string;
  command: string;
  exit: number | null;
  duration_ms: number;
  /** sha256 of the check's combined output; the output itself stays out of the record (digest-only). */
  output_sha256: string;
}

/**
 * Where the repository's admission journal stood when the record was written (ADR-0063 owner decision Q6): its path
 * under the git dir, record count and head digest. Present only when a journal existed. Additive and optional: a
 * reader that predates it ignores it, so the check runs only in a gantry that knows the field.
 */
export interface RunRecordAdmissionJournal {
  path: string;
  count: number;
  head_digest: string;
}

export interface RunRecord {
  schema: typeof RUN_RECORD_SCHEMA;
  kind: "verify";
  msn_id: string;
  /** Repo-relative mission path. */
  mission_path: string;
  /** Commit the checks ran on; the working tree was clean, so this names the tree exactly. */
  head: string;
  tree: string;
  /** sha256 of the canonical effective law (roots, forbidden zones, gate, contract digest) the checks enforced. */
  law_sha256: string;
  checks: RunRecordCheck[];
  status: "PASS";
  issued_at: string;
  admission_journal?: RunRecordAdmissionJournal;
}

/** Digest of a record in canonical form (the envelope payload bytes): the ledger receipt entry's run_record_sha256. */
export function runRecordDigest(record: RunRecord): string {
  return sha256Hex(canonicalJson(record));
}

export type RunRecordFindingKind = "missing" | "mismatch" | "stale";

export interface RunRecordFinding {
  kind: RunRecordFindingKind;
  reason: string;
  stalePaths?: string[];
}

export interface RunRecordExpectation {
  msnId: string;
  missionPath: string;
  lawSha256: string;
  /** True when the record's head is an ancestor of (or equal to) HEAD. */
  headIsAncestor: boolean;
  /** Paths under the skill roots changed since the record's head (committed or working tree). */
  changedSinceHead: string[];
  /** Why the admission journal does not match the record's anchor (truncated, rewritten, missing), or null. */
  admissionJournalProblem?: string | null;
}

/** Every check the record names exited 0, and it names one; a record says PASS and its exit codes must agree. */
export const checksPassed = (record: { checks?: unknown }): boolean =>
  Array.isArray(record.checks) && record.checks.length > 0 && record.checks.every((c: { exit?: unknown } | null) => c?.exit === 0);

/** Judge a record against what the current verify expects. One finding at most, the first that applies. */
export function evaluateRunRecord(record: RunRecord | null, expect: RunRecordExpectation): RunRecordFinding | null {
  if (!record) return { kind: "missing", reason: `no run record for ${expect.msnId}` };
  if (record.schema !== RUN_RECORD_SCHEMA) return { kind: "mismatch", reason: `run record schema ${String(record.schema)} is not ${RUN_RECORD_SCHEMA}` };
  if (record.status !== "PASS") return { kind: "mismatch", reason: `run record status ${String(record.status)} is not PASS` };
  if (!checksPassed(record)) return { kind: "mismatch", reason: "the run record names no check, or one that did not exit 0" };
  if (record.msn_id !== expect.msnId) return { kind: "mismatch", reason: `run record is for ${record.msn_id}, not ${expect.msnId}` };
  if (record.mission_path !== expect.missionPath) return { kind: "mismatch", reason: `run record names mission ${record.mission_path}, not ${expect.missionPath}` };
  if (record.law_sha256 !== expect.lawSha256) return { kind: "mismatch", reason: "the mission law changed since the record (roots, forbidden zones, gate or contract)" };
  if (!expect.headIsAncestor) return { kind: "mismatch", reason: `run record head ${record.head.slice(0, 12)} is not an ancestor of HEAD` };
  if (expect.admissionJournalProblem) return { kind: "mismatch", reason: `the admission journal does not match the record's anchor: ${expect.admissionJournalProblem}` };
  if (expect.changedSinceHead.length > 0) {
    const shown = expect.changedSinceHead.slice(0, 5);
    const suffix = expect.changedSinceHead.length > 5 ? ` (+${String(expect.changedSinceHead.length - 5)} more)` : "";
    return { kind: "stale", reason: `skill roots changed since the record at ${record.head.slice(0, 12)}: ${shown.join(", ")}${suffix}`, stalePaths: expect.changedSinceHead };
  }
  return null;
}
