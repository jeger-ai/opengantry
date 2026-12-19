// MSN-0455 (#400 S3.4c): the broker's answers and its policy-file read, split from broker.ts to keep it under the arch
// file cap. The policy file is read through one held fd (node:fs, the TOCTOU defence, owner decision).
import fs from "node:fs";
import path from "node:path";
import { decide } from "#core/admission.js";
import type {
  ADMISSION_SCHEMA_IDS,
  AdmissionCapabilityRow,
  AdmissionDecision,
  AdmissionFamily,
  AdmissionHarness,
  AdmissionPlatform,
  AdmissionRequest,
  AdmissionState,
} from "#core/schemas/admission-schema.js";
import { isAdmissionJournalRefusal } from "./journal-file.js";

const BROKER_RESPONSE_SCHEMA = "opengantry.admission-broker-response.v1";

type BrokerHost = { platform: AdmissionPlatform; harness: AdmissionHarness };

/** What `prepare` hands a client: the broker-assigned fields of one request. */
export interface RequestTemplate {
  schema: typeof ADMISSION_SCHEMA_IDS.request;
  kind: AdmissionFamily;
  operationId: string;
  attemptId: string;
  nonce: string;
  acceptedContractDigest: string;
  resolvedPolicyDigest: string;
  actorIdentity: AdmissionRequest["actorIdentity"];
  capabilityEvidence: AdmissionRequest["capabilityEvidence"];
}

export interface BrokerResponse {
  schema: typeof BROKER_RESPONSE_SCHEMA;
  type: "prepare" | "dispatch" | "reconcile" | "capabilities" | "error";
  ok: boolean;
  template?: RequestTemplate;
  decision?: AdmissionDecision | null;
  state?: AdmissionState | "not-dispatched";
  /** Why an attempt was refused or not dispatched: a reason code, or a journal condition. */
  refusal?: string | null;
  /** Record digests of the receipts journaled for this message, in order. */
  receipts?: string[];
  result?: Record<string, string | number | null> | null;
  detail?: string;
  capabilities?: { host: BrokerHost; dispatched: readonly AdmissionFamily[]; rows: AdmissionCapabilityRow[] };
}

export function reply(type: BrokerResponse["type"], fields: Omit<BrokerResponse, "schema" | "type">): BrokerResponse {
  return { schema: BROKER_RESPONSE_SCHEMA, type, ...fields };
}

export function stateOfDecision(d: AdmissionDecision["decision"]): AdmissionState {
  return d === "allow" ? "authorized" : d === "deny" ? "denied" : d;
}

export function journalErrorCode(err: unknown): string {
  return isAdmissionJournalRefusal(err) && err.gxtCode === "GXT_ADMISSION_JOURNAL_FULL" ? "journal_full" : "journal_unavailable";
}

export function journalRefusal(decision: AdmissionDecision, err: unknown): BrokerResponse {
  const detail = `the decision could not be journaled (${err instanceof Error ? err.message : String(err)}); nothing was dispatched`;
  return reply("dispatch", { ok: false, decision, state: "not-dispatched", refusal: journalErrorCode(err), receipts: [], result: null, detail });
}

/** The fixed answer once the denial budget is spent: no decision, no receipt, nothing journaled. */
export function denialBudgetResponse(): BrokerResponse {
  return reply("error", { ok: false, state: "not-dispatched", refusal: "denial_budget_exhausted", receipts: [], result: null, detail: "denial budget exhausted: the broker accepts no new requests; dispatches already authorized complete" });
}

/** Over the connection cap: a fixed refusal before anything is read, journaled nowhere (counted in the input summary). */
export function tooManyConnectionsResponse(): BrokerResponse {
  return reply("error", { ok: false, state: "not-dispatched", refusal: "too_many_connections", receipts: [], result: null, detail: "too many open connections to the broker; try again" });
}

const POLICY_FILE_RULE = "must be a regular file (not a symlink) owned by this user and not group or world writable";

/**
 * Why the policy file may not be used, or null. It must be a regular file (never followed through a symlink) owned by
 * this user and not group or world writable, in a directory that is not group or world writable. `serve` checks this
 * at start, and the broker again at every reload.
 */
export function policyFileProblem(file: string): string | null {
  const read = readPolicyFile(file, null);
  return read.kind === "refused" ? read.problem : null;
}

type PolicyRead = { kind: "unchanged" } | { kind: "refused"; problem: string } | { kind: "read"; key: string; text: string };

/** Check and read the policy file through one held fd; `unchanged` when its identity and times match `previousKey`. */
export function readPolicyFile(file: string, previousKey: string | null): PolicyRead {
  const dir = path.dirname(file);
  try {
    const dst = fs.statSync(dir);
    if (!dst.isDirectory() || (dst.mode & 0o022) !== 0) return { kind: "refused", problem: `the policy file's directory ${dir} must not be group or world writable` };
  } catch (err) {
    return { kind: "refused", problem: `the policy file's directory ${dir}: ${(err as NodeJS.ErrnoException).code ?? String(err)}` };
  }
  let fd: number | null = null;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const st = fs.fstatSync(fd, { bigint: true });
    if (!st.isFile() || Number(st.uid) !== process.getuid?.() || (Number(st.mode) & 0o022) !== 0) return { kind: "refused", problem: `the policy file ${file} ${POLICY_FILE_RULE}` };
    const key = `${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`;
    if (key === previousKey) return { kind: "unchanged" };
    return { kind: "read", key, text: fs.readFileSync(fd, "utf8") };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code ?? String(err);
    return { kind: "refused", problem: code === "ELOOP" ? `the policy file ${file} ${POLICY_FILE_RULE}` : `the policy file ${file}: ${code}` };
  } finally {
    if (fd !== null) fs.closeSync(fd);
  }
}

/** A malformed message gets a deny decision computed over what arrived (digest of the input), never a crash. */
export function malformed(detail: string, host: BrokerHost, input: unknown = null): BrokerResponse {
  const decision = decide(input, null, null, undefined, { decidedAt: new Date().toISOString(), host });
  return reply("error", { ok: false, decision, state: "denied", refusal: "request_malformed", receipts: [], result: null, detail });
}
