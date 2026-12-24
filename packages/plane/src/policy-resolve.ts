// MSN-0447 (#400 S3.1b): the policy pointer and the offline resolution over FsService. Floor rules stay pure.
import { Cause, Effect, Exit } from "effect";
import { parseLawFileDocument, type LawFileSource } from "#core/law-file.js";
import { isRefusal, type Refusal, type RefusalOf, refusal } from "#core/refusal.js";
import { readLawFileAtEffect } from "#git/repo-text.js";
import type { FsError, FsService } from "#git/services.js";
import type { FlightTelemetryBodyMode, LedgerMode, SignatureTier } from "#core/config.js";
import { GXT_ERROR, type GxtErrorCode } from "#core/error-codes.js";
import { loadCachedBundle } from "./policy-bundle.js";
import {
  POLICY_POINTER_SCHEMA_VERSION,
  type PolicyConfigFloor,
  type PolicyPointer,
  type PolicyPointerState,
} from "./policy-types.js";
import type { OrgPolicyBundle } from "./policy-types.js";

const SIGNATURE_RANK: Record<SignatureTier, number> = { off: 0, warn: 1, require: 2 };
const LEDGER_MODE_RANK: Record<LedgerMode, number> = { off: 0, local: 1 };
const BODY_MODE_RANK: Record<FlightTelemetryBodyMode, number> = { full: 0, hash_only: 1 };

export interface FloorRule {
  readonly label: string;
  violation(floor: PolicyConfigFloor, local: PolicyConfigFloor): string | undefined;
}

function rankRule<T extends string>(input: {
  label: string;
  rank: Record<T, number>;
  fallback: T;
  pick: (c: PolicyConfigFloor) => T | undefined;
  skipIfUnset?: boolean;
  message: (need: T, have: T) => string;
}): FloorRule {
  return {
    label: input.label,
    violation(floor, local) {
      const need = input.pick(floor);
      if (need === undefined && input.skipIfUnset === true) return undefined;
      const needVal = need ?? input.fallback;
      const have = input.pick(local) ?? input.fallback;
      if (input.rank[needVal] > input.rank[have]) return input.message(needVal, have);
      return undefined;
    },
  };
}

function flagRule(label: string, pick: (c: PolicyConfigFloor) => boolean | undefined): FloorRule {
  return {
    label,
    violation(floor, local) {
      if (pick(floor) && !pick(local)) return `${label} floor is true`;
      return undefined;
    },
  };
}

/** Tighten-only checks: org floor vs local config. Only `config_floor` is enforced in 3.3.0. */
export const FLOOR_RULES: readonly FloorRule[] = [
  rankRule({
    label: "planner_signature",
    rank: SIGNATURE_RANK,
    fallback: "off",
    skipIfUnset: true,
    pick: (c) => c.planner_signature,
    message: (need, have) => `planner_signature floor ${need} > local ${have}`,
  }),
  rankRule({
    label: "ledger_signature",
    rank: SIGNATURE_RANK,
    fallback: "off",
    skipIfUnset: true,
    pick: (c) => c.ledger_signature,
    message: (need, have) => `ledger_signature floor ${need} > local ${have}`,
  }),
  rankRule({
    label: "ledger.mode",
    rank: LEDGER_MODE_RANK,
    fallback: "off",
    pick: (c) => c.ledger_mode,
    message: (need, have) => `ledger.mode floor ${need} > local ${have}`,
  }),
  rankRule({
    label: "flight_telemetry.body_mode",
    rank: BODY_MODE_RANK,
    fallback: "full",
    pick: (c) => c.flight_telemetry?.body_mode,
    message: (need) => `flight_telemetry.body_mode floor ${need} > local`,
  }),
  flagRule("break_glass.require_ledger_entry", (c) => c.break_glass?.require_ledger_entry),
];

export function configFloorViolations(floor: PolicyConfigFloor, local: PolicyConfigFloor): string[] {
  const out: string[] = [];
  for (const rule of FLOOR_RULES) {
    const msg = rule.violation(floor, local);
    if (msg) out.push(msg);
  }
  return out;
}

/** The pointer as gantry init writes it: no url and no pin. Anything half filled counts as pinned, and loadCachedBundle refuses it. */
const isScaffold = (p: PolicyPointer): boolean => `${p.source.url}${p.pinned_commit}${p.bundle_sha256}`.trim() === "";

type Drift = RefusalOf<typeof GXT_ERROR.POLICY_DRIFT>;
const drift = (message: string, hint?: string): Drift => refusal(GXT_ERROR.POLICY_DRIFT, message, hint === undefined ? {} : { hint });

/** A pointer document validated; `rel` names the file in the messages. */
export function parsePolicyPointerDocument(rel: string, parsed: unknown): Effect.Effect<PolicyPointer, Drift> {
  if (typeof parsed !== "object" || parsed === null) return Effect.fail(drift(`${rel} must be an object`));
  const rec = parsed as Record<string, unknown>;
  const source = rec.source as Record<string, unknown> | undefined;
  if (rec.schema_version !== POLICY_POINTER_SCHEMA_VERSION) return Effect.fail(drift(`${rel} schema_version must be ${POLICY_POINTER_SCHEMA_VERSION}`));
  if (!source || source.kind !== "git" || typeof source.url !== "string" || typeof source.ref !== "string") {
    return Effect.fail(drift(`${rel} source must be {kind:git,url,ref}`));
  }
  if (typeof rec.bundle_path !== "string" || typeof rec.pinned_commit !== "string" || typeof rec.bundle_sha256 !== "string") {
    return Effect.fail(drift(`${rel} missing bundle_path, pinned_commit, or bundle_sha256`));
  }
  if (/^[\\/]|(?:^|[\\/])\.\.(?:[\\/]|$)/.test(rec.bundle_path)) return Effect.fail(drift(`${rel} bundle_path must stay inside the policy repository`));
  return Effect.succeed({
    schema_version: POLICY_POINTER_SCHEMA_VERSION,
    source: { kind: "git", url: source.url, ref: source.ref },
    bundle_path: rec.bundle_path,
    pinned_commit: rec.pinned_commit,
    bundle_sha256: rec.bundle_sha256,
  });
}

/** The state a pointer file describes: scaffold when its url and both pins are empty, else pinned. */
export function policyPointerState(file: LawFileSource): Effect.Effect<Exclude<PolicyPointerState, { kind: "absent" }>, Drift> {
  return Effect.try({
    try: () => parseLawFileDocument(file),
    catch: () => drift(`${file.rel} is not valid ${file.kind.toUpperCase()}`, "fix the policy pointer or remove it"),
  }).pipe(
    Effect.flatMap((parsed) => parsePolicyPointerDocument(file.rel, parsed)),
    Effect.map((pointer) => ({ kind: isScaffold(pointer) ? ("scaffold" as const) : ("pinned" as const), pointer })),
  );
}

export function loadPolicyPointer(root: string): Effect.Effect<PolicyPointerState, Drift | Refusal | FsError, FsService> {
  return Effect.flatMap(readLawFileAtEffect(root, "policy-pointer"), (file): Effect.Effect<PolicyPointerState, Drift> => (file ? policyPointerState(file) : Effect.succeed({ kind: "absent" })));
}

export type OrgPolicyOk = {
  ok: true;
  present: boolean;
  pointer: PolicyPointer | null;
  bundle: OrgPolicyBundle | null;
};

export type OrgPolicyFail = {
  ok: false;
  code: GxtErrorCode;
  message: string;
};

export type OrgPolicyResolveResult = OrgPolicyOk | OrgPolicyFail;

export type OrgPolicySnapshot = {
  present: boolean;
  pointer: PolicyPointer | null;
  bundle: OrgPolicyBundle | null;
};

export function orgPolicySnapshot(resolved: OrgPolicyOk): OrgPolicySnapshot {
  return { present: resolved.present, pointer: resolved.pointer, bundle: resolved.bundle };
}

/** Any failure of the resolution, refusal or not, as the fail result 4.x's catch-all made of it. */
function failFromCause(cause: Cause.Cause<unknown>): OrgPolicyFail {
  const found = Cause.findErrorOption(cause);
  const e: unknown = found._tag === "Some" ? found.value : Cause.squash(cause);
  if (isRefusal(e)) return { ok: false, code: e.gxtCode as GxtErrorCode, message: e.message };
  return { ok: false, code: GXT_ERROR.POLICY_DRIFT, message: e instanceof Error ? e.message : String(e) };
}

/** Offline: pointer + cache only. Never fetches. A failure is the `ok: false` result, never a refusal. */
export function resolveOrgPolicy(root: string): Effect.Effect<OrgPolicyResolveResult, never, FsService> {
  const resolved = Effect.gen(function* () {
    const state = yield* loadPolicyPointer(root);
    switch (state.kind) {
      case "absent":
        return { ok: true, present: false, pointer: null, bundle: null } satisfies OrgPolicyOk;
      case "scaffold":
        return { ok: true, present: false, pointer: state.pointer, bundle: null } satisfies OrgPolicyOk;
      case "pinned":
        return { ok: true, present: true, pointer: state.pointer, bundle: yield* loadCachedBundle(root, state.pointer) } satisfies OrgPolicyOk;
    }
  });
  // eslint-disable-next-line no-restricted-syntax -- refusal-ok: every failure, a defect too, becomes the ok: false result 4.x's catch-all returned
  return Effect.map(Effect.exit(resolved), (exit): OrgPolicyResolveResult => (Exit.isSuccess(exit) ? exit.value : failFromCause(exit.cause)));
}

export function resolveOrgPolicyOrThrow(root: string): Effect.Effect<OrgPolicyOk, Refusal, FsService> {
  return Effect.flatMap(resolveOrgPolicy(root), (resolved) => (resolved.ok ? Effect.succeed(resolved) : Effect.fail(refusal(resolved.code, resolved.message))));
}
