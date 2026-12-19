// MSN-0450 (#400 S3.2c): keyless signing over the SigstoreApi service. SigstoreLive imports `sigstore` inside each
// call (never while the layer is built); SigstoreTest (testing/sigstore-test.ts) takes a stand-in. A missing identity or a failed signing refuses
// GXT_VERIFY_SIGN_NO_IDENTITY or GXT_VERIFY_SIGN_FAILED (InputRefusal, exit 2).
import { Context, Data, Effect, Layer } from "effect";
import { GXT_ERROR } from "#core/error-codes.js";
import { EXIT_CODE } from "#core/exit-codes.js";
import { type RefusalOf, refusal } from "#core/refusal.js";
import { canonicalReceiptUtf8 } from "#git/receipt-signing.js";
import type { VerifyContractResult } from "./run.js";

/**
 * Keyless signing of a verify result (ADR-0055): a Sigstore bundle over the same canonical payload `--sign` signs,
 * with a short-lived certificate for the CI's OIDC identity and a transparency-log entry. The only network path in
 * verify: `sigstore` is loaded when a keyless signature is made or checked, never in a default run.
 */

/** The OIDC issuer of GitHub Actions job tokens, the default `--certificate-oidc-issuer`. */
export const GITHUB_ACTIONS_ISSUER = "https://token.actions.githubusercontent.com";

/**
 * A Sigstore bundle as JSON (v0.3: media type, verification material with the certificate and the transparency-log
 * entries, the message signature). Typed by the fields verify reads, so the declarations do not pull in sigstore's.
 */
export interface SigstoreBundle {
  mediaType: string;
  verificationMaterial: { tlogEntries: { logIndex: string }[] } & Record<string, unknown>;
  [field: string]: unknown;
}

export interface KeylessSignature {
  kind: "sigstore";
  payload_encoding: "canonical_json_utf8";
  /** Signing certificate, signature and transparency-log entry (Sigstore bundle v0.3). */
  bundle: SigstoreBundle;
}

/** A Sigstore call that failed (signing, or a signature that does not verify). */
export class SigstoreFailed extends Data.TaggedError("SigstoreFailed")<{ readonly message: string }> {}

/** The part of `sigstore` verify uses, as a service: SigstoreLive in use, SigstoreTest in tests. */
export class SigstoreApi extends Context.Service<
  SigstoreApi,
  {
    readonly sign: (payload: Buffer) => Effect.Effect<SigstoreBundle, SigstoreFailed>;
    readonly verify: (bundle: SigstoreBundle, payload: Buffer, options: Record<string, string>) => Effect.Effect<{ identity?: { subjectAlternativeName?: string } }, SigstoreFailed>;
  }
>()("@jeger-ai/opengantry-verify/SigstoreApi") {}

/** The calls of the `sigstore` package, as SigstoreTest takes them. */
export interface SigstoreCalls {
  sign(payload: Buffer): Promise<SigstoreBundle>;
  verify(bundle: SigstoreBundle, payload: Buffer, options: Record<string, string>): Promise<{ identity?: { subjectAlternativeName?: string } }>;
}

/**
 * SigstoreApi over `calls`, loaded when a method runs: a failed load stays the defect it was in 4.x; a rejected call is
 * SigstoreFailed.
 */
export function sigstoreOver(load: () => Promise<SigstoreCalls>): SigstoreApi["Service"] {
  const call = <A>(f: (calls: SigstoreCalls) => Promise<A>) =>
    Effect.flatMap(
      Effect.promise(load),
      (calls) => Effect.tryPromise({ try: () => f(calls), catch: (err) => new SigstoreFailed({ message: message(err) }) }),
    );
  return SigstoreApi.of({
    sign: (payload) => call((c) => c.sign(payload)),
    verify: (bundle, payload, options) => call((c) => c.verify(bundle, payload, options)),
  });
}

/** `sigstore`, imported inside each call, never while the layer is built: a default run never loads it. */
export const SigstoreLive: Layer.Layer<SigstoreApi> = Layer.succeed(SigstoreApi, sigstoreOver(async () => (await import("sigstore")) as unknown as SigstoreCalls));


export interface KeylessCheck {
  /** Regular expression the certificate identity (a workflow URI or an email address) must match. */
  identity: string;
  issuer: string;
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Whether sigstore can get an OIDC token without a browser: `SIGSTORE_ID_TOKEN`, or a GitHub Actions job with `id-token: write`. */
function hasAmbientIdentity(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(env.SIGSTORE_ID_TOKEN) || Boolean(env.ACTIONS_ID_TOKEN_REQUEST_URL && env.ACTIONS_ID_TOKEN_REQUEST_TOKEN);
}

function payloadOf(result: Partial<VerifyContractResult>): Buffer {
  // Sign exactly what the result file holds: the JSON round trip drops keys whose value is undefined.
  return Buffer.from(canonicalReceiptUtf8(JSON.parse(JSON.stringify(result)) as Partial<VerifyContractResult>), "utf8");
}

/** What keyless signing refuses with. */
export type KeylessRefusal = RefusalOf<typeof GXT_ERROR.VERIFY_SIGN_NO_IDENTITY> | RefusalOf<typeof GXT_ERROR.VERIFY_SIGN_FAILED>;

/** `--sign keyless`: the result with a Sigstore bundle as its signature. Exit 2 without an identity or when signing fails. */
export function signVerifyResultKeyless(result: VerifyContractResult, env: NodeJS.ProcessEnv = process.env): Effect.Effect<VerifyContractResult, KeylessRefusal, SigstoreApi> {
  return Effect.gen(function* () {
    if (!hasAmbientIdentity(env)) {
      return yield* Effect.fail(
        refusal(
          GXT_ERROR.VERIFY_SIGN_NO_IDENTITY,
          "--sign keyless needs an OIDC identity: run in a GitHub Actions job with `permissions: id-token: write`, or set SIGSTORE_ID_TOKEN",
          { exitCode: EXIT_CODE.USAGE },
        ),
      );
    }
    const sigstore = yield* SigstoreApi;
    const bundle = yield* sigstore.sign(payloadOf(result)).pipe(
      // eslint-disable-next-line no-restricted-syntax -- refusal-ok: a failed Sigstore call is the GXT_VERIFY_SIGN_FAILED refusal 4.x threw
      Effect.mapError((err) => refusal(GXT_ERROR.VERIFY_SIGN_FAILED, `keyless signing failed: ${err.message}`, { exitCode: EXIT_CODE.USAGE })),
    );
    return { ...result, signature: { kind: "sigstore", payload_encoding: "canonical_json_utf8", bundle } };
  });
}

/** The Rekor log index of a keyless signature, for the summary line. */
export function keylessLogIndex(signature: KeylessSignature): string | null {
  return signature.bundle.verificationMaterial.tlogEntries[0]?.logIndex ?? null;
}

/** `--certificate-identity`: a problem unless the result carries a keyless signature by a matching identity. */
export function checkKeylessSignature(
  result: Partial<VerifyContractResult>,
  check: KeylessCheck,
): Effect.Effect<{ problem: string | null; signer: string | null }, KeylessRefusal, SigstoreApi> {
  return Effect.gen(function* () {
    const signature = result.signature;
    if (!signature) return { problem: "the result is not signed", signer: null };
    if (signature.kind !== "sigstore") return { problem: "the result is not signed keyless (Sigstore)", signer: null };
    const sigstore = yield* SigstoreApi;
    const identity: Record<string, string> = check.identity.includes("@") && !check.identity.includes("://")
      ? { certificateIdentityEmail: check.identity }
      : { certificateIdentityURI: check.identity };
    // A signature that does not verify is the problem the check reports, not a failure.
    // eslint-disable-next-line no-restricted-syntax -- refusal-ok: SigstoreFailed is the check's answer here, as the caught rejection was in 4.x
    const verified = yield* Effect.result(sigstore.verify(signature.bundle, payloadOf(result), { ...identity, certificateIssuer: check.issuer }));
    if (verified._tag === "Failure") return { problem: `the keyless signature does not verify for ${check.identity} from ${check.issuer} (${verified.failure.message})`, signer: null };
    return { problem: null, signer: verified.success.identity?.subjectAlternativeName ?? check.identity };
  });
}
