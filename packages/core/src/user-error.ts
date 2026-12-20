import { gxtCodeFromGantryUserError } from "./error-codes.js";
import { EXIT_CODE } from "./exit-codes.js";
import { hasRefusalFamily, isRefusal, refusal, type Refusal } from "./refusal.js";

/**
 * MSN-0466 (#400 S3.8b, ADR-0064): an internal alias over `Refusal`; S6.1 deletes it. `new GantryUserError(code,
 * message, hint?, exitCode = 1)` builds the refusal of `code` (a legacy name maps as `gxtCodeFromGantryUserError` maps
 * it), and `instanceof GantryUserError` is `isRefusal`. A code without a refusal family is a defect that names it.
 */
export type GantryUserError = Refusal;

interface GantryUserErrorConstructor {
  new (code: string, message: string, hint?: string, exitCode?: number): Refusal;
  [Symbol.hasInstance](u: unknown): u is Refusal;
}

function userRefusal(code: string, message: string, hint?: string, exitCode: number = EXIT_CODE.FAILURE): Refusal {
  const gxtCode = gxtCodeFromGantryUserError(code);
  if (!hasRefusalFamily(gxtCode)) throw new Error(`${gxtCode} has no refusal family: add it to GXT_ERROR and REFUSAL_FAMILY (ADR-0064)`);
  return refusal(gxtCode, message, { hint, exitCode });
}

export const GantryUserError = Object.defineProperty(
  function GantryUserError(code: string, message: string, hint?: string, exitCode?: number): Refusal {
    return userRefusal(code, message, hint, exitCode);
  },
  Symbol.hasInstance,
  { value: isRefusal },
) as unknown as GantryUserErrorConstructor;

/** True for any refusal (the alias of `isRefusal`, MSN-0466). */
export function isGantryUserError(e: unknown): e is GantryUserError {
  return isRefusal(e);
}

/** The message of anything thrown. */
export function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
