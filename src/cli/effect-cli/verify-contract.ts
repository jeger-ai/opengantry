// MSN-0480 (#400 S5.6): the flags of a standalone verify contract (ADR-0051), shared by `gantry verify --contract` and
// the gantry-verify bin, where the contract is the positional argument. The bin's bundle loads this module and not
// verify.ts, so mission verify stays out of it.
import { Command, Flag } from "effect/cli";
import { bool, handle, json, optionalArg, optionalString } from "./command.js";

/** `--name` or `--name=<value>`: true without a value, undefined when absent (argv.ts joins `--name value`). */
const optionalValue = (name: string, description: string) =>
  Flag.String(name).pipe(
    Flag.withDescription(description),
    Flag.withOptionalValue(""),
    Flag.optional,
    Flag.map((o): string | true | undefined => (o._tag === "None" ? undefined : o.value === "" ? true : o.value)),
  );

export const contractFlag = optionalValue("contract", "Standalone verify contract instead of a mission: verify.yaml (default) or a JSON gate contract (gate.json)");

export const contractFlags = (standalone: boolean) => {
  const w = (text: string): string => (standalone ? text : `With --contract: ${text}`);
  return {
    base: optionalString("base", w("base commit (required for a committed contract)")),
    worktree: bool("worktree", w("include uncommitted and untracked work (check before committing)")),
    quick: bool("quick", w("skip heavy checks")),
    baseline: bool("baseline", w("at the base, record which checks already fail")),
    baselineFile: optionalString("baseline-file", w("baseline file (default verify-baseline.json beside the contract)")),
    checkResult: optionalString("check-result", w("pass only if that result passed in a full run for this HEAD, base and contract")),
    out: optionalString("out", w("write the result to <file>: opengantry.verify-result.v2 when the contract has a dependencies policy, else opengantry.verify-result.v1")),
    criticalityRecord: optionalString("criticality-record", w("write the criticality classifier's input (it holds the diff) and verdict to <dir>")),
    sign: optionalValue(
      "sign",
      `${standalone ? "With --out" : "With --contract and --out, or with --export"}: sign the result with the git signing key, or \`keyless\` with Sigstore through the CI's OIDC identity (network)`,
    ),
    allowedSigners: optionalString("allowed-signers", "With --check-result: also require a good signature by a key in this ssh-keygen allowed-signers file"),
    certificateIdentity: optionalString("certificate-identity", "With --check-result: also require a keyless signature whose certificate identity (workflow URI or email) matches"),
    certificateOidcIssuer: optionalString("certificate-oidc-issuer", "With --certificate-identity: the identity's OIDC issuer (default https://token.actions.githubusercontent.com)"),
  };
};

/** commander's options object: a flag that is off or absent is left out, as commander leaves it undefined. */
export function defined<T extends Record<string, unknown>>(o: T): Partial<T> {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined && v !== false)) as Partial<T>;
}

export const verifyBinCommand = Command.make(
  "gantry-verify",
  {
    contract: optionalArg("contract", "verify.yaml (default) or a JSON gate contract (gate.json)"),
    ...contractFlags(true),
    json: json("Print the result (or the baseline, or the check) as JSON on stdout"),
    format: optionalString("format", "text (default) | json | sarif | junit"),
  },
  (o) => handle({ json: o.json, format: o.format }, async () => (await import("../commands/verify-contract.js")).runVerifyContractCommand({ ...defined(o), contract: o.contract ?? true })),
).pipe(Command.withDescription("Decide whether a change may land, from one contract (verify.yaml or a JSON gate contract), without .gitagent/"));
