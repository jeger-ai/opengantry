// MSN-0446 (#400 S3.1a): issued_at defaults to effect's Clock, so a test drives it with TestClock.
import crypto from "node:crypto";
import { Effect } from "effect";
import { canonicalJson } from "#core/canonical-json.js";
import { nowIso } from "#core/clock.js";
import { LEDGER_GENESIS_HASH } from "#core/constants.js";

export const LEDGER_ENTRY_SCHEMA_VERSION = "1.0.0" as const;

export const LEDGER_ENTRY_KINDS = [
  "receipt",
  "verify_findings",
  "break_glass",
  "policy_pin",
] as const;

export type LedgerEntryKind = (typeof LEDGER_ENTRY_KINDS)[number];

/**
 * A passing verify (ADR-0043, ADR-0061): digest-only, pointing at the committed run record when the mission has one.
 * Pre-4.0 entries carried other fields (receipt_sha256, envelope_sha, …); the chain hashes payloads as written, so they
 * still verify.
 */
export interface ReceiptLedgerPayload {
  verify_status?: string;
  run_record_sha256?: string;
  /** `gantry ledger append` without an envelope. */
  source?: string;
}

export interface VerifyFindingsLedgerPayload {
  failed_gate: string;
  findings_digest?: string;
  fingerprints?: string[];
  message?: string;
}

export interface BreakGlassLedgerPayload {
  reason_sha256: string;
  error_code: string;
}

export interface PolicyPinLedgerPayload {
  policy_id: string;
  bundle_sha256: string;
  pinned_commit: string;
}

export type LedgerPayloadFor<K extends LedgerEntryKind> = K extends "receipt"
  ? ReceiptLedgerPayload
  : K extends "verify_findings"
    ? VerifyFindingsLedgerPayload
    : K extends "break_glass"
      ? BreakGlassLedgerPayload
      : K extends "policy_pin"
        ? PolicyPinLedgerPayload
        : never;

interface LedgerEntryBase {
  schema_version: typeof LEDGER_ENTRY_SCHEMA_VERSION;
  /** Pre-4.0 entries carry the org id and the peppered repository hash; 4.0 writes neither (ADR-0061). */
  org_id?: string;
  repository_hash?: string;
  msn_id: string;
  git_head: string;
  payload_sha256: string;
  prev_entry_hash: string;
  issued_at: string;
}

export type LedgerEntry =
  | (LedgerEntryBase & { entry_kind: "receipt"; payload: ReceiptLedgerPayload })
  | (LedgerEntryBase & { entry_kind: "verify_findings"; payload: VerifyFindingsLedgerPayload })
  | (LedgerEntryBase & { entry_kind: "break_glass"; payload: BreakGlassLedgerPayload })
  | (LedgerEntryBase & { entry_kind: "policy_pin"; payload: PolicyPinLedgerPayload });

export function sha256Utf8(text: string): string {
  return crypto.createHash("sha256").update(text, "utf8").digest("hex");
}

export function entryHash(entry: LedgerEntry): string {
  return sha256Utf8(canonicalJson(entry));
}

export function genesisPrevHash(): string {
  return LEDGER_GENESIS_HASH;
}

export function buildLedgerEntry<K extends LedgerEntryKind>(input: {
  kind: K;
  msn_id: string;
  git_head: string;
  payload: LedgerPayloadFor<K>;
  prev_entry_hash: string;
  issued_at?: string;
}): Effect.Effect<Extract<LedgerEntry, { entry_kind: K }>> {
  return Effect.map(input.issued_at === undefined ? nowIso : Effect.succeed(input.issued_at), (issued_at) => ({
    schema_version: LEDGER_ENTRY_SCHEMA_VERSION,
    entry_kind: input.kind,
    msn_id: input.msn_id,
    git_head: input.git_head,
    payload_sha256: sha256Utf8(canonicalJson(input.payload)),
    payload: input.payload,
    prev_entry_hash: input.prev_entry_hash,
    issued_at,
  }) as Extract<LedgerEntry, { entry_kind: K }>);
}
