// The append lives in packages/plane; this adds the configured signing and the ledger mode.
import { Cause, Effect } from "effect";
import { asGantryUserError } from "#core/refusal.js";
import { errorMessage, isGantryUserError } from "#core/user-error.js";
import type { FsError, FsService, GitService } from "#git/services.js";
import type { Refusal } from "#core/refusal.js";
import { loadGxtConfigEffect } from "../gxt-config.js";
import { resolveLedgerMode, resolveLedgerSignatureTier } from "#core/config.js";
import { GXT_ERROR } from "#core/error-codes.js";
import { appendLedgerEntry as appendWithSign } from "#plane/ledger-append.js";
import type { LedgerEntry, LedgerEntryKind, LedgerPayloadFor } from "#plane/ledger-entry.js";

function ledgerSignRequested(root: string, explicit?: boolean): Effect.Effect<boolean, FsError | Refusal, FsService> {
  if (explicit === true) return Effect.succeed(true);
  return Effect.map(loadGxtConfigEffect(root), (config) => {
    const tier = resolveLedgerSignatureTier(config);
    return tier === "warn" || tier === "require";
  });
}

type PlaneAppend<K extends LedgerEntryKind> = ReturnType<typeof appendWithSign<K>>;

export function appendLedgerEntry<K extends LedgerEntryKind>(
  root: string,
  input: { kind: K; msn_id: string; payload: LedgerPayloadFor<K>; sign?: boolean; issued_at?: string },
): Effect.Effect<Effect.Success<PlaneAppend<K>>, Effect.Error<PlaneAppend<K>> | FsError | Refusal, Effect.Services<PlaneAppend<K>> | FsService> {
  return Effect.flatMap(ledgerSignRequested(root, input.sign), (sign) => appendWithSign(root, { ...input, sign }));
}

/** What an append did: the entry, nothing because the ledger is off, or why it failed (the caller reports it). */
export type LedgerAppendOutcome<K extends LedgerEntryKind> =
  | { kind: "appended"; entry: Extract<LedgerEntry, { entry_kind: K }> }
  | { kind: "disabled" }
  | { kind: "failed"; code: string; message: string };

export function appendLedgerIfEnabled<K extends LedgerEntryKind>(
  root: string,
  kind: K,
  msnId: string,
  payload: LedgerPayloadFor<K>,
): Effect.Effect<LedgerAppendOutcome<K>, never, GitService | FsService> {
  // eslint-disable-next-line no-restricted-syntax -- refusal-ok: an unreadable config stays the defect it was before the append
  return Effect.flatMap(Effect.orDie(loadGxtConfigEffect(root)), (config) => {
    if (resolveLedgerMode(config) !== "local") return Effect.succeed({ kind: "disabled" } as const);
    return appendLedgerEntry(root, { kind, msn_id: msnId, payload }).pipe(
      Effect.map((entry): LedgerAppendOutcome<K> => ({ kind: "appended", entry })),
      // eslint-disable-next-line no-restricted-syntax -- refusal-ok: any failure is the failed outcome the caller reports, as the catch was
      Effect.catchCause((cause) =>
        Effect.sync((): LedgerAppendOutcome<K> => {
          const e = asGantryUserError(Cause.squash(cause));
          const code = isGantryUserError(e) ? e.gxtCode : GXT_ERROR.LEDGER_CHAIN_BROKEN;
          return { kind: "failed", code, message: errorMessage(e) };
        }),
      ),
    );
  });
}

/** The warning line for a failed append; null otherwise. */
export function ledgerFailureLine(outcome: LedgerAppendOutcome<LedgerEntryKind>): string | null {
  return outcome.kind === "failed" ? `ledger append failed (${outcome.code}): ${outcome.message}` : null;
}
