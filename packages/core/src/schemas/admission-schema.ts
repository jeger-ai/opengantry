/**
 * Operation admission records (ADR-0063 decisions 2-4, 6 and 8; issue #356 R1 ADM02, ADM03, ADM06, ADM08; owner
 * decision Q9). Every object is closed: decode with `onExcessProperty: "error"` (schemaProblems does), so an unknown
 * field, kind, level or state is rejected, never ignored. `schemas/admission/*.schema.json` is generated from this module by `npm run gen:admission-schemas`; a test
 * fails when the committed files drift. These are records, not authority: a serialized decision or permit grants
 * nothing (ADR-0063 decision 4).
 */
import { Schema } from "effect";
import { taggedUnion } from "./issues.js";

/** The seven operation families (ADR-0063 decision 2, ADM01). */
export const ADMISSION_FAMILIES = [
  "artifact.read",
  "workspace.write",
  "process.spawn",
  "dependency.materialize",
  "network.connect",
  "git.publish",
  "delivery.mutate",
] as const;
export type AdmissionFamily = (typeof ADMISSION_FAMILIES)[number];

/** The five support levels, in ADR-0063 decision 1 order. */
export const ADMISSION_LEVELS = ["prevention", "unproven", "detection", "audit-only", "unsupported"] as const;
export type AdmissionLevel = (typeof ADMISSION_LEVELS)[number];

/** Target platform rows (coverage page, owner decisions Q2 and Q8). WSL2 is not Windows (ADM05). */
export const ADMISSION_PLATFORMS = ["ubuntu-26.04-x64", "macos-26.2-arm64", "windows-11-x64"] as const;
export type AdmissionPlatform = (typeof ADMISSION_PLATFORMS)[number];

/** Harness columns of the coverage page: CC, CU, CX, HL, RB. */
export const ADMISSION_HARNESSES = ["claude-code", "cursor", "codex-cli", "headless", "repository"] as const;
export type AdmissionHarness = (typeof ADMISSION_HARNESSES)[number];

const ADMISSION_DECISIONS = ["allow", "deny", "unsupported", "held"] as const;
export type AdmissionDecisionValue = (typeof ADMISSION_DECISIONS)[number];

/** Lifecycle states (ADR-0063 decision 6). */
export const ADMISSION_STATES = [
  "received",
  "authorized",
  "denied",
  "unsupported",
  "held",
  "expired",
  "dispatch-intent",
  "confirmed",
  "failed",
  "unknown",
  "reconciled-confirmed",
  "reconciled-failed",
] as const;
export type AdmissionState = (typeof ADMISSION_STATES)[number];

/** Closed reason codes. #355 extends the list only under the `dependency.` prefix (ADR-0063 decision 9). */
const ADMISSION_REASON_CODES = [
  "request_malformed",
  "policy_invalid",
  "policy_changed",
  "policy_denied",
  "capability_absent",
  "capability_mismatch",
  "evidence_missing",
  "approval_missing",
  "advisory_denied",
  "advisory_held",
  "permit_malformed",
  "permit_expired",
  "permit_reused",
  "request_changed",
  "authority_changed",
  "capability_changed",
  "permit_unknown",
  "context_invalid",
] as const;
export type AdmissionReasonCode = (typeof ADMISSION_REASON_CODES)[number] | `dependency.${string}`;

export const ADMISSION_SCHEMA_IDS = {
  request: "opengantry.admission-request.v1",
  decision: "opengantry.admission-decision.v1",
  permit: "opengantry.admission-permit.v1",
  receipt: "opengantry.admission-receipt.v1",
  journalRecord: "opengantry.admission-journal-record.v1",
  policy: "opengantry.admission-policy.v1",
  advisory: "opengantry.admission-advisory.v1",
  capabilities: "opengantry.admission-capabilities.v1",
} as const;

/** Default request cap: 64 KiB of UTF-8 JSON (ADM02). */
export const ADMISSION_REQUEST_MAX_BYTES = 64 * 1024;
/** Default and maximum permit lifetime on the broker's monotonic clock (ADM03). */
export const ADMISSION_PERMIT_MAX_LIFETIME_MS = 30_000;

/**
 * Patterns. The `u` flag matters: effect exports a pattern to JSON Schema only for a Unicode RegExp and silently drops
 * it otherwise (MSN-0435). Every pattern here means the same with and without it.
 */
const SHA256 = /^[0-9a-f]{64}$/u;
/** Broker-assigned identifiers: printable, no whitespace or path separators. */
const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u;
const RULE_ID = /^[a-z0-9][a-z0-9._-]{0,63}$/u;
const CAPABILITY_ID = /^[a-z0-9.-]+\/[a-z-]+\/[a-z.]+$/u;
const DEPENDENCY_REASON = /^dependency\.[a-z0-9_]{1,64}$/u;
/** zod's `z.iso.datetime()` pattern, verbatim, so the ported timestamps keep their verdicts. */
const ISO_UTC =
  /^(?:(?:\d\d[2468][048]|\d\d[13579][26]|\d\d0[48]|[02468][048]00|[13579][26]00)-02-29|\d{4}-(?:(?:0[13578]|1[02])-(?:0[1-9]|[12]\d|3[01])|(?:0[469]|11)-(?:0[1-9]|[12]\d|30)|(?:02)-(?:0[1-9]|1\d|2[0-8])))T(?:(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z))$/u;

const pattern = (re: RegExp) => Schema.String.check(Schema.isPattern(re));
const sha256 = pattern(SHA256);
const id = pattern(ID);
const ruleId = pattern(RULE_ID);
const capabilityId = pattern(CAPABILITY_ID);
const isoUtc = pattern(ISO_UTC);
/** 128-bit broker nonce, lower-case hex. Prevents replay; not a secret. */
const nonce = pattern(/^[0-9a-f]{32}$/u);
const gitObject = pattern(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u);
const hostName = pattern(/^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$|^\[[0-9a-f:.]+\]$/u);
const int = (min: number, max = Number.MAX_SAFE_INTEGER) => Schema.Number.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(min), Schema.isLessThanOrEqualTo(max));
const fraction = Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0), Schema.isLessThanOrEqualTo(1));
const level = Schema.Literals(ADMISSION_LEVELS);
const harness = Schema.Literals(ADMISSION_HARNESSES);

/**
 * A canonical absolute path: POSIX (`/a/b`) or a Windows drive path (`C:\a\b`). No `.`, `..` or empty segment, no
 * trailing separator except the root, no control character or line terminator (C0 with NUL, DEL, C1, U+2028/9): these
 * ranges stay in the regex, not a refine, as schemas/admission/ publishes it to JSON Schema users (MSN-0390). The `..`
 * lookahead scans with `[\s\S]` so a newline cannot hide a later segment. The broker resolves symlinks, not the candidate.
 */
const canonicalPath = Schema.String.check(
  Schema.isMaxLength(4096),
  Schema.isPattern(
    /^(?![\s\S]*(?:^|[\\/])\.{1,2}(?:[\\/]|$))(?:\/|(?:\/[^/\x00-\x1f\x7f-\x9f\u2028\u2029]+)+|[A-Z]:\\|[A-Z]:(?:\\[^\\/:*?"<>|\x00-\x1f\x7f-\x9f\u2028\u2029]+)+)$/u, // eslint-disable-line no-control-regex -- intended, see above
  ),
);

/** Stable file identity: device+inode on POSIX, volume serial plus file id on Windows (decimal or hex strings). */
const fileIdentity = taggedUnion("scheme", [
  Schema.Struct({ scheme: Schema.Literal("posix"), device: pattern(/^\d{1,20}$/u), inode: pattern(/^\d{1,20}$/u) }),
  Schema.Struct({ scheme: Schema.Literal("windows"), volumeSerial: pattern(/^[0-9a-f]{8,16}$/u), fileId: pattern(/^[0-9a-f]{16,32}$/u) }),
]);
const fileRef = Schema.Struct({ path: canonicalPath, identity: Schema.NullOr(fileIdentity) });

const artifactReadResource = taggedUnion("target", [
  Schema.Struct({ target: Schema.Literal("file"), path: canonicalPath, identity: Schema.NullOr(fileIdentity) }),
  Schema.Struct({ target: Schema.Literal("secret"), secretRef: pattern(/^[a-z0-9][a-z0-9._/-]{0,127}$/u) }),
]);
const workspaceWriteResource = Schema.Struct({ path: canonicalPath, parent: fileRef, priorContentDigest: Schema.Union([sha256, Schema.Literal("absent")]) });
const processSpawnResource = Schema.Struct({ executable: fileRef, executableDigest: sha256, cwd: fileRef, environmentAllowlistDigest: sha256 });
/** Supplied by #355 (ADR-0062): the normalized graph and the admitted artifact set, as digests. */
const dependencyMaterializeResource = Schema.Struct({ ecosystem: Schema.Literal("npm"), graphDigest: sha256, artifactSetDigest: sha256, permittedScriptsDigest: sha256 });
/** Canonical origin, resolved by the broker. */
const networkConnectResource = Schema.Struct({ scheme: Schema.Literals(["https", "http", "ssh", "git", "tcp"]), host: hostName, port: int(1, 65535) });
/** `remoteUrl` carries no credentials: https/ssh URL without a password, or `user@host:path`; no control character. */
const remoteUrl = Schema.String.check(
  Schema.isMaxLength(2048),
  Schema.isPattern(/^(?:(?:https|ssh):\/\/(?:[A-Za-z0-9._-]+@)?[a-z0-9.-]+(?::\d{1,5})?\/[^\s@:\x00-\x1f\x7f-\x9f]+|[A-Za-z0-9._-]+@[a-z0-9.-]+:[^\s@:\x00-\x1f\x7f-\x9f]+)$/u), // eslint-disable-line no-control-regex -- intended, as canonicalPath
);
const gitPublishResource = Schema.Struct({
  remoteUrl,
  ref: pattern(/^refs\/(?:heads|tags|notes)\/[A-Za-z0-9._/-]{1,200}$/u),
  expectedOldHead: Schema.NullOr(gitObject),
  newHead: gitObject,
});
const precondition = taggedUnion("kind", [
  Schema.Struct({ kind: Schema.Literal("head-sha"), value: gitObject }),
  Schema.Struct({ kind: Schema.Literal("etag"), value: pattern(/^[\x21-\x7e]{1,256}$/u) }),
  Schema.Struct({ kind: Schema.Literal("absent") }),
]);
const deliveryMutateResource = Schema.Struct({
  host: hostName,
  project: pattern(/^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/u),
  objectType: ruleId,
  objectId: pattern(/^[A-Za-z0-9._:-]{1,128}$/u),
  mutation: ruleId,
  precondition,
});

const actorIdentity = Schema.Struct({ harness, sessionId: id, taskId: id });
const capabilityEvidence = Schema.Struct({ capabilityId, level, probeDigest: Schema.NullOr(sha256) });

const requestBase = {
  schema: Schema.Literal(ADMISSION_SCHEMA_IDS.request),
  operationId: id,
  attemptId: id,
  acceptedContractDigest: sha256,
  resolvedPolicyDigest: sha256,
  actorIdentity,
  argsDigest: sha256,
  capabilityEvidence,
  nonce,
};
const requestFor = <K extends AdmissionFamily, R extends Schema.Top>(kind: K, resourceIdentity: R) =>
  Schema.Struct({ ...requestBase, kind: Schema.Literal(kind), resourceIdentity });

/**
 * ADM02. The per-kind `resourceIdentity` shape is selected by `kind`; an unknown kind matches no branch. Every object
 * here is closed: decode with `onExcessProperty: "error"` (schemaProblems does).
 */
export const admissionRequestSchema = taggedUnion("kind", [
  requestFor("artifact.read", artifactReadResource),
  requestFor("workspace.write", workspaceWriteResource),
  requestFor("process.spawn", processSpawnResource),
  requestFor("dependency.materialize", dependencyMaterializeResource),
  requestFor("network.connect", networkConnectResource),
  requestFor("git.publish", gitPublishResource),
  requestFor("delivery.mutate", deliveryMutateResource),
], "OpenGantryAdmissionRequest");
export type AdmissionRequest = typeof admissionRequestSchema.Type;

/** Policy limits, and the longest legal `policyRuleIds`: every rule plus every advisory rule. Never truncated. */
const ADMISSION_MAX_RULES = 256;
const ADMISSION_MAX_ADVISORY_RULES = 64;
const ADMISSION_MAX_RULE_IDS = ADMISSION_MAX_RULES + ADMISSION_MAX_ADVISORY_RULES;

const reasonCode = Schema.Union([Schema.Literals(ADMISSION_REASON_CODES), pattern(DEPENDENCY_REASON)]);

/** ADM03. `decisionDigest` is the sha256 of the canonical decision without that field. */
export const admissionDecisionSchema = Schema.Struct({
  schema: Schema.Literal(ADMISSION_SCHEMA_IDS.decision),
  decision: Schema.Literals(ADMISSION_DECISIONS),
  requestDigest: sha256,
  operationId: Schema.NullOr(id),
  attemptId: Schema.NullOr(id),
  policyRuleIds: Schema.Array(ruleId).check(Schema.isMaxLength(ADMISSION_MAX_RULE_IDS)),
  reasonCodes: Schema.Array(reasonCode).check(Schema.isMaxLength(32)),
  resolvedPolicyDigest: Schema.NullOr(sha256),
  capabilityId: Schema.NullOr(capabilityId),
  /** The matched cell's level from the capability report, never from the request; null when no cell matched. */
  capabilityLevel: Schema.NullOr(level),
  advisoryDigest: Schema.NullOr(sha256),
  /** Null only on a `context_invalid` deny, when the broker's own clock reading was not an ISO UTC time. */
  decidedAt: Schema.NullOr(isoUtc),
  decisionDigest: sha256,
})
  .check(
    Schema.makeFilter((d: { capabilityId: string | null; capabilityLevel: string | null }) =>
      (d.capabilityId === null) === (d.capabilityLevel === null) ? true : { path: [], issue: "capabilityId and capabilityLevel are both null or both set" },
    ),
  )
  .annotate({ description: "OpenGantryAdmissionDecision" });
export type AdmissionDecision = typeof admissionDecisionSchema.Type;

/**
 * A broker-held permit (ADM03). Times are milliseconds on the broker's local monotonic clock, identified by
 * `clockId` (one boot of one broker); they are never compared with wall-clock time or another clock.
 */
export const admissionPermitSchema = Schema.Struct({
  schema: Schema.Literal(ADMISSION_SCHEMA_IDS.permit),
  requestDigest: sha256,
  decisionDigest: sha256,
  resolvedPolicyDigest: sha256,
  capabilityId,
  capabilityLevel: level,
  operationId: id,
  attemptId: id,
  authority: Schema.Struct({ brokerId: id, epoch: int(0) }),
  clock: Schema.Struct({ kind: Schema.Literal("monotonic"), clockId: id }),
  issuedAtMs: int(0),
  expiresAtMs: int(0),
})
  .check(
    Schema.makeFilter((p: { issuedAtMs: number; expiresAtMs: number }) =>
      p.expiresAtMs > p.issuedAtMs && p.expiresAtMs - p.issuedAtMs <= ADMISSION_PERMIT_MAX_LIFETIME_MS
        ? true
        : { path: [], issue: `permit lifetime must be positive and at most ${ADMISSION_PERMIT_MAX_LIFETIME_MS} ms` },
    ),
  )
  .annotate({ description: "OpenGantryAdmissionPermit" });
export type AdmissionPermit = typeof admissionPermitSchema.Type;

/** What the broker resolves for `decide` (S2.5c): an ISO UTC time, its own host cell, and the approvals it verified. */
export const admissionDecideContextSchema = Schema.Struct({
  decidedAt: isoUtc,
  host: Schema.Struct({ platform: Schema.Literals(ADMISSION_PLATFORMS), harness }),
  approvals: Schema.optionalKey(Schema.Array(Schema.Struct({ requestDigest: sha256 }))),
});

/** Redacted provenance: who observed, and a digest of what they observed. Never raw output or secrets. */
const provenance = Schema.Struct({ observer: id, evidenceDigest: Schema.NullOr(sha256) });
const receiptBase = {
  schema: Schema.Literal(ADMISSION_SCHEMA_IDS.receipt),
  operationId: id,
  attemptId: id,
  requestDigest: sha256,
  actorIdentity,
  capabilityId: Schema.NullOr(capabilityId),
  observedLevel: level,
};

/** ADM08. A decision or an effect; no field can claim a rollback (ADM-T05). */
export const admissionReceiptSchema = taggedUnion("receiptKind", [
  Schema.Struct({
    ...receiptBase,
    receiptKind: Schema.Literal("decision"),
    decision: Schema.Literals(ADMISSION_DECISIONS),
    decisionDigest: sha256,
    policyRuleIds: Schema.Array(ruleId).check(Schema.isMaxLength(ADMISSION_MAX_RULE_IDS)),
    reasonCodes: Schema.Array(reasonCode).check(Schema.isMaxLength(32)),
    resolvedPolicyDigest: Schema.NullOr(sha256),
    acceptedContractDigest: sha256,
  }),
  Schema.Struct({
    ...receiptBase,
    receiptKind: Schema.Literal("effect"),
    state: Schema.Literals(["dispatch-intent", "confirmed", "failed", "unknown", "reconciled-confirmed", "reconciled-failed", "expired"]),
    ambiguity: Schema.NullOr(Schema.Literals(["crash", "timeout", "lost-acknowledgement"])),
    provenance,
  }),
], "OpenGantryAdmissionReceipt");
export type AdmissionReceipt = typeof admissionReceiptSchema.Type;

/** One line of the append-only journal (owner decision Q6). `prevDigest` chains; 64 zeros starts the chain. */
export const admissionJournalRecordSchema = Schema.Struct({
  schema: Schema.Literal(ADMISSION_SCHEMA_IDS.journalRecord),
  seq: int(0),
  prevDigest: sha256,
  receipt: admissionReceiptSchema,
  recordDigest: sha256,
}).annotate({ description: "OpenGantryAdmissionJournalRecord" });
export type AdmissionJournalRecord = typeof admissionJournalRecordSchema.Type;

/** A level a contract may require. Q4: nothing is required by default. */
const requiredLevel = Schema.Literals(["prevention", "detection", "audit-only"]);

const policyRule = {
  id: ruleId,
  harness: Schema.optionalKey(harness),
  effect: Schema.Literals(["allow", "deny"]),
  requireApproval: Schema.Boolean,
};
const NON_SPAWN_FAMILIES = ADMISSION_FAMILIES.filter((f): f is Exclude<AdmissionFamily, "process.spawn"> => f !== "process.spawn");

/**
 * The resolved, tighten-only admission policy the evaluator reads (ADR-0063 decision 4). Rules match by family and,
 * optionally, harness and (for process.spawn) executable digest. Advisory rules may only tighten (Q5).
 */
export const admissionPolicySchema = Schema.Struct({
  schema: Schema.Literal(ADMISSION_SCHEMA_IDS.policy),
  requirements: Schema.Struct(Object.fromEntries(ADMISSION_FAMILIES.map((f) => [f, Schema.optionalKey(requiredLevel)])) as {
    readonly [F in AdmissionFamily]: Schema.optionalKey<typeof requiredLevel>;
  }),
  rules: Schema.Array(
    Schema.Union([
      Schema.Struct({ ...policyRule, kind: Schema.Literal("process.spawn"), executableDigest: Schema.optionalKey(sha256) }),
      Schema.Struct({ ...policyRule, kind: Schema.Literals(NON_SPAWN_FAMILIES) }),
    ]),
  ).check(Schema.isMaxLength(ADMISSION_MAX_RULES)),
  advisoryRules: Schema.Array(
    Schema.Struct({ id: ruleId, signal: ruleId, atLeast: fraction, effect: Schema.Literals(["held", "deny", "require-approval"]) }),
  ).check(Schema.isMaxLength(ADMISSION_MAX_ADVISORY_RULES)),
}).annotate({ description: "OpenGantryAdmissionPolicy" });
export type AdmissionPolicy = typeof admissionPolicySchema.Type;

/** AI output (ADR-0063 decision 7): recorded and digested, read only to tighten. */
export const admissionAdvisorySchema = Schema.Struct({
  schema: Schema.Literal(ADMISSION_SCHEMA_IDS.advisory),
  source: id,
  signals: Schema.Array(Schema.Struct({ name: ruleId, value: fraction })).check(Schema.isMaxLength(32)),
}).annotate({ description: "OpenGantryAdmissionAdvisory" });

const evidenceRef = pattern(/^[A-Za-z0-9._/-]{1,200}$/u);
const token = (max: number) => pattern(new RegExp(`^[A-Za-z0-9._+-]{1,${max}}$`, "u"));
const note = Schema.optionalKey(Schema.String.check(Schema.isMaxLength(400)));
const capabilityEvidenceRef = taggedUnion("kind", [
  Schema.Struct({ kind: Schema.Literal("inventory"), ref: evidenceRef, inventoryLevel: pattern(/^[a-z/ -]{1,64}$/u), note }),
  Schema.Struct({
    kind: Schema.Literal("canary"),
    ref: evidenceRef,
    probeDigest: sha256,
    harnessVersion: token(64),
    /** sha256 of the sandbox runtime package the probe actually ran (MSN-0391). */
    runtimeDigest: Schema.optionalKey(sha256),
    /** The host the probe ran on (MSN-0391); the probe digest binds the full record. */
    host: Schema.optionalKey(
      Schema.Struct({
        kernel: token(64),
        apparmorRestrictUserns: Schema.Literals(["0", "1", "absent"]),
        bwrap: Schema.NullOr(token(32)),
        /** A process inside bwrap could create a user namespace with capabilities (MSN-0395, PR #379 review). */
        nestedUserns: Schema.optionalKey(Schema.Boolean),
        /** The AppArmor profile files for bwrap on the host: `/etc/apparmor.d/bwrap`, and Ubuntu's bwrap-userns-restrict. */
        apparmorBwrapProfile: Schema.optionalKey(Schema.Literals(["installed", "absent"])),
        apparmorUsernsRestrictProfile: Schema.optionalKey(Schema.Literals(["enabled", "disabled", "absent"])),
      }),
    ),
    note,
  }),
]);

/** One cell of the capability matrix. `prevention` requires canary evidence (ADR-0063 decision 1). */
export const admissionCapabilityRowSchema = Schema.Struct({
  capabilityId,
  platform: Schema.Literals(ADMISSION_PLATFORMS),
  harness,
  family: Schema.Literals(ADMISSION_FAMILIES),
  level,
  evidence: capabilityEvidenceRef,
}).check(
  Schema.makeFilter((r: { capabilityId: string; platform: string; harness: string; family: string }) =>
    r.capabilityId === `${r.platform}/${r.harness}/${r.family}` ? true : { path: [], issue: "capabilityId must be platform/harness/family" },
  ),
  Schema.makeFilter((r: { level: string; evidence: { kind: string } }) =>
    r.level !== "prevention" || r.evidence.kind === "canary" ? true : { path: [], issue: "prevention needs canary evidence" },
  ),
);
export type AdmissionCapabilityRow = typeof admissionCapabilityRowSchema.Type;

export const admissionCapabilityReportSchema = Schema.Struct({
  schema: Schema.Literal(ADMISSION_SCHEMA_IDS.capabilities),
  inventoryCommit: pattern(/^[0-9a-f]{7,40}$/u),
  rows: Schema.Array(admissionCapabilityRowSchema).check(Schema.isMaxLength(1024)),
}).annotate({ description: "OpenGantryAdmissionCapabilityReport" });
export type AdmissionCapabilityReport = typeof admissionCapabilityReportSchema.Type;

/**
 * The schemas published as JSON Schema, keyed by output file name, with the cross-field rules JSON Schema cannot express.
 * A consumer that validates only against the JSON Schema accepts records that break these rules; it must also run the
 * Effect Schema decoder or the reference validator in packages/core/src/admission*.ts.
 */
const ADMISSION_JSON_SCHEMA_SOURCES: readonly (readonly [string, string, Schema.Top, readonly string[]])[] = [
  ["admission-request.v1.schema.json", ADMISSION_SCHEMA_IDS.request, admissionRequestSchema, ["the canonical JSON of the request is at most 65536 bytes (parseAdmissionRequest)"]],
  [
    "admission-decision.v1.schema.json",
    ADMISSION_SCHEMA_IDS.decision,
    admissionDecisionSchema,
    ["decisionDigest is the sha256 of the canonical decision without decisionDigest (decisionDigest)", "capabilityId and capabilityLevel are both null or both set"],
  ],
  [
    "admission-permit.v1.schema.json",
    ADMISSION_SCHEMA_IDS.permit,
    admissionPermitSchema,
    [`expiresAtMs > issuedAtMs and the lifetime is at most ${ADMISSION_PERMIT_MAX_LIFETIME_MS} ms`, "a permit authorizes only if its digest is in the issuing broker's state (checkPermit)"],
  ],
  ["admission-receipt.v1.schema.json", ADMISSION_SCHEMA_IDS.receipt, admissionReceiptSchema, []],
  [
    "admission-journal-record.v1.schema.json",
    ADMISSION_SCHEMA_IDS.journalRecord,
    admissionJournalRecordSchema,
    ["recordDigest is the sha256 of the canonical record without recordDigest", "seq counts from 0 and prevDigest chains to the record before, 64 zeros first (verifyAdmissionJournal)"],
  ],
  ["admission-policy.v1.schema.json", ADMISSION_SCHEMA_IDS.policy, admissionPolicySchema, []],
  ["admission-advisory.v1.schema.json", ADMISSION_SCHEMA_IDS.advisory, admissionAdvisorySchema, []],
  [
    "admission-capabilities.v1.schema.json",
    ADMISSION_SCHEMA_IDS.capabilities,
    admissionCapabilityReportSchema,
    ["each row's capabilityId is platform/harness/family", "a prevention row needs canary evidence", "every platform x harness x family cell appears exactly once (checkCapabilityReport)"],
  ],
];

/** An Effect Schema as JSON Schema, objects closed as the decoder reads them. */
function effectJsonSchema(schema: Schema.Top): Record<string, unknown> {
  const { schema: json, definitions } = Schema.toJsonSchemaDocument(schema, { onExcessProperty: "error" });
  return { ...(json as Record<string, unknown>), ...(Object.keys(definitions).length > 0 ? { $defs: definitions } : {}) };
}

/**
 * JSON Schema (draft 2020-12) for every admission record, keyed by file name, as `scripts/gen-admission-schemas.mjs`
 * writes them. JSON Schema checks structure only; the cross-field rules it cannot state are listed in each `$comment`.
 */
export function admissionJsonSchemas(): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [file, schemaId, schema, rules] of ADMISSION_JSON_SCHEMA_SOURCES) {
    const json = effectJsonSchema(schema);
    const crossField = rules.length === 0 ? "No cross-field rules beyond this structure." : `Cross-field rules this JSON Schema cannot express: ${rules.join("; ")}.`;
    out[file] = {
      $schema: "https://json-schema.org/draft/2020-12/schema",
      $id: `https://opengantry.local/schemas/${schemaId}.json`,
      $comment: `Generated from packages/core/src/schemas/admission-schema.ts (ADR-0063, owner decision Q9). Do not edit. ${crossField} Validate with the Effect Schema decoder or the reference validator in packages/core/src/admission*.ts as well; JSON Schema alone accepts records that break these rules.`,
      ...Object.fromEntries(Object.entries(json).filter(([k]) => k !== "$schema")),
    };
  }
  return out;
}
