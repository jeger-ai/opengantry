// MSN-0419 (#400 S2.2): ssh-keygen and gpg run through ProcService, and each signing or verification call keeps its
// temp files in one mkdtempScoped directory (0700) that the scope removes, on failure too. The scope and the runs
// that use it sit in one runBridgeSync (ADR-0064 §4a: a scoped resource may not span a bridge).
import os from "node:os";
import path from "node:path";
import { Effect } from "effect";

import { canonicalJson } from "#core/canonical-json.js";
import { runBridgeSync } from "#core/run-bridge.js";
import { bridgePlatform } from "./bridge-platform.js";
import { gitConfigGet } from "./git.js";
import { FsService, type FsError, GitService, type ProcBroken, ProcService } from "./services.js";

export type ReceiptSignatureKind = "ssh" | "gpg" | "none";
export type ReceiptSignatureVerifyStatus = "good" | "bad" | "unknown";
export type ReceiptPayloadEncoding = "canonical_json_utf8";

export interface ReceiptSignature {
  kind: ReceiptSignatureKind;
  signature_b64: string;
  payload_encoding?: ReceiptPayloadEncoding;
  key_fingerprint?: string;
  signer_principal?: string;
  verify_status?: ReceiptSignatureVerifyStatus;
}

const RECEIPT_SIGN_NAMESPACE = "gxt";

/** spawnSync's own default, which these runs had in 4.x (ProcService's default is git's 32 MiB). */
const MAX_BUFFER = 1024 * 1024;

const utf8 = (b: Uint8Array): string => Buffer.from(b.buffer, b.byteOffset, b.byteLength).toString("utf8");

type Platformed<A> = Effect.Effect<A, ProcBroken | FsError, FsService | ProcService>;

/**
 * Run `f` with a fresh temp directory, removed when it ends. A run that did not reach an exit code is `fallback`, as a
 * failed spawnSync was; a file error throws, as fs did.
 */
function withTempDir<A>(prefix: string, fallback: A, f: (dir: string, fs: FsService["Service"], proc: ProcService["Service"]) => Platformed<A>): A {
  return runBridgeSync(inTempDir(prefix, fallback, f), bridgePlatform());
}

/** `f` in a scoped temp directory; a run that broke is the fallback, as a failed spawnSync was in 4.x. */
function inTempDir<A>(prefix: string, fallback: A, f: (dir: string, fs: FsService["Service"], proc: ProcService["Service"]) => Platformed<A>): Effect.Effect<A, FsError, FsService | ProcService> {
  return Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* Effect.service(FsService);
      const proc = yield* Effect.service(ProcService);
      const dir = yield* fs.mkdtempScoped(prefix);
      return yield* f(dir, fs, proc);
    }),
    // eslint-disable-next-line no-restricted-syntax -- refusal-ok: ProcBroken is a service failure, not a refusal; a failed spawnSync was the fallback in 4.x
  ).pipe(Effect.catchTag("ProcBroken", () => Effect.succeed(fallback)));
}

function expandHome(value: string): string {
  if (value.startsWith("~/")) {
    return path.join(os.homedir(), value.slice(2));
  }
  return value;
}

function resolveSigningFormat(repoRoot: string): "ssh" | "gpg" {
  const fmt = gitConfigGet(repoRoot, "gpg.format")?.toLowerCase();
  return fmt === "ssh" ? "ssh" : "gpg";
}

function resolveSigningKey(repoRoot: string): string | null {
  const key = gitConfigGet(repoRoot, "user.signingkey");
  return key?.trim() ? key.trim() : null;
}

/** A key file named by `user.signingkey`: `~/` is home, a relative path is relative to the repository, as git reads it. */
function signingKeyFile(repoRoot: string, signingKey: string): string {
  return path.resolve(repoRoot, expandHome(signingKey));
}

function sshPrivateKeyPath(repoRoot: string, signingKey: string): string {
  const file = signingKeyFile(repoRoot, signingKey);
  return file.endsWith(".pub") ? file.slice(0, -4) : file;
}

function sshPublicKeyPath(repoRoot: string, signingKey: string): string {
  const file = signingKeyFile(repoRoot, signingKey);
  return file.endsWith(".pub") ? file : `${file}.pub`;
}

/** `ssh-keygen -Y sign` over `message` in `dir`, with the key file `keyFile` (a public key signs through ssh-agent), or null. */
function sshSignIn(dir: string, fs: FsService["Service"], proc: ProcService["Service"], keyFile: string, namespace: string, message: string): Platformed<Buffer | null> {
  const messagePath = path.join(dir, "message.txt");
  return Effect.gen(function* () {
    yield* fs.writeAtomic(messagePath, message);
    const result = yield* proc.run("ssh-keygen", ["-Y", "sign", "-f", keyFile, "-n", namespace, messagePath], { maxBuffer: MAX_BUFFER });
    if (result.status !== 0) return null;
    // The armored signature is ASCII, so reading it as text loses nothing; no file means no signature.
    return yield* fs.readText(`${messagePath}.sig`).pipe(
      Effect.map((sig) => Buffer.from(sig, "utf8")),
      // eslint-disable-next-line no-restricted-syntax -- refusal-ok: NotFound is a service failure, not a refusal; no signature file meant null in 4.x
      Effect.catchTag("NotFound", () => Effect.succeed(null)),
    );
  });
}

function sshSign(keyFile: string, namespace: string, message: string): Buffer | null {
  return withTempDir("gxt-sign-", null, (dir, fs, proc) => sshSignIn(dir, fs, proc, keyFile, namespace, message));
}

/**
 * An armored SSH signature over `message` for `namespace` with the git signing key, as git signs commits: `gpg.format`
 * ssh, `user.signingkey` a key file (a `.pub` signs through ssh-agent) or a `key::` literal. Null when not configured
 * or signing fails. The break-glass note uses it (MSN-0385).
 */
export function sshSignWithGitKey(repoRoot: string, message: string, namespace: string): string | null {
  const signingKey = resolveSigningKey(repoRoot);
  if (!signingKey || resolveSigningFormat(repoRoot) !== "ssh") return null;
  if (!signingKey.startsWith("key::")) return sshSign(signingKeyFile(repoRoot, signingKey), namespace, message)?.toString("utf8") ?? null;
  return withTempDir("gxt-signing-key-", null, (dir, fs, proc) => {
    const keyFile = path.join(dir, "signing-key.pub");
    return fs.writeAtomic(keyFile, `${signingKey.slice("key::".length)}\n`, { mode: 0o600 }).pipe(
      Effect.andThen(sshSignIn(dir, fs, proc, keyFile, namespace, message)),
      Effect.map((sig) => sig?.toString("utf8") ?? null),
    );
  });
}

/** Canonical UTF-8 JSON of a body without its signature: what `verify --sign` and the export envelope sign. */
export function canonicalReceiptUtf8(signed: object): string {
  const { signature: _signature, ...body } = signed as { signature?: unknown };
  return canonicalJson(body);
}

/** `git config --get key`, trimmed; null when unset, empty or the run broke (as gitConfigGet). */
function configGet(repoRoot: string, key: string): Effect.Effect<string | null, never, GitService> {
  return Effect.flatMap(Effect.service(GitService), (git) => git.run(repoRoot, ["config", "--get", key])).pipe(
    Effect.map((r) => (r.ok && r.stdout.trim() ? r.stdout.trim() : null)),
    // eslint-disable-next-line no-restricted-syntax -- refusal-ok: GitBroken is a service failure, not a refusal; a broken run read as unset in 4.x
    Effect.catchTag("GitBroken", () => Effect.succeed(null)),
  );
}

/** A run whose child did not reach an exit code is `fallback`, as a failed spawnSync was. */
const orFallback = <A, B>(fallback: B) => (run: Effect.Effect<A, ProcBroken | FsError, FsService | ProcService>) =>
  // eslint-disable-next-line no-restricted-syntax -- refusal-ok: ProcBroken is a service failure, not a refusal; a failed spawnSync was the fallback in 4.x
  run.pipe(Effect.catchTag("ProcBroken", () => Effect.succeed(fallback)));

/**
 * The signature {@link signReceiptMessage} returns, as an Effect for ported callers (MSN-0446): the same steps, temp
 * directory and fallbacks.
 */
export function signReceiptMessageEffect(
  repoRoot: string,
  message: string,
  payloadEncoding: ReceiptPayloadEncoding,
): Effect.Effect<ReceiptSignature | null, FsError, GitService | FsService | ProcService> {
  return Effect.gen(function* () {
    const signingKey = yield* configGet(repoRoot, "user.signingkey");
    if (!signingKey) return null;
    const fs = yield* FsService;
    const proc = yield* ProcService;
    if ((yield* configGet(repoRoot, "gpg.format"))?.toLowerCase() === "ssh") {
      const keyPath = sshPrivateKeyPath(repoRoot, signingKey);
      const sig = yield* Effect.scoped(Effect.flatMap(fs.mkdtempScoped("gxt-sign-"), (dir) => sshSignIn(dir, fs, proc, keyPath, RECEIPT_SIGN_NAMESPACE, message))).pipe(orFallback(null));
      if (!sig) return null;
      const fingerprint = yield* proc.run("ssh-keygen", ["-l", "-f", sshPublicKeyPath(repoRoot, signingKey)], { maxBuffer: MAX_BUFFER }).pipe(
        Effect.map((r) => (r.status === 0 ? /SHA256:([A-Za-z0-9+/=]+)/.exec(utf8(r.stdout).trim()) : null)),
        Effect.map((match) => (match ? `SHA256:${match[1]}` : undefined)),
        orFallback(undefined),
      );
      return {
        kind: "ssh",
        signature_b64: sig.toString("base64"),
        payload_encoding: payloadEncoding,
        key_fingerprint: fingerprint ?? path.basename(keyPath),
        verify_status: "unknown",
      };
    }
    const stdout = yield* proc.run("gpg", ["--detach-sign", "--armor", "--local-user", signingKey, "--output", "-"], { input: message, maxBuffer: MAX_BUFFER }).pipe(
      Effect.map((r) => (r.status === 0 ? utf8(r.stdout).trim() : null)),
      orFallback(null),
    );
    if (!stdout) return null;
    return {
      kind: "gpg",
      signature_b64: Buffer.from(stdout, "utf8").toString("base64"),
      payload_encoding: payloadEncoding,
      key_fingerprint: signingKey,
      verify_status: "unknown",
    };
  });
}

export function signReceiptMessage(repoRoot: string, message: string, payloadEncoding: ReceiptPayloadEncoding): ReceiptSignature | null {
  return runBridgeSync(signReceiptMessageEffect(repoRoot, message, payloadEncoding), bridgePlatform());
}

/**
 * Verify a signature against an allowed-signers file (a team's or CI's list, `ssh-keygen` ALLOWED SIGNERS format)
 * instead of the local signing key, and name the signer. SSH only: other kinds report `unknown`.
 */
export function verifySignatureWithAllowedSigners(
  message: string,
  signature: ReceiptSignature,
  allowedSignersFile: string,
): { status: ReceiptSignatureVerifyStatus; principal: string | null } {
  return runBridgeSync(verifySignatureWithAllowedSignersEffect(message, signature, allowedSignersFile), bridgePlatform());
}

/** {@link verifySignatureWithAllowedSigners} as an Effect over FsService and ProcService (MSN-0450, #400 S3.2c). */
export function verifySignatureWithAllowedSignersEffect(
  message: string,
  signature: ReceiptSignature,
  allowedSignersFile: string,
): Effect.Effect<{ status: ReceiptSignatureVerifyStatus; principal: string | null }, FsError, FsService | ProcService> {
  if (signature.kind !== "ssh") return Effect.succeed({ status: "unknown", principal: null });
  const bad = { status: "bad", principal: null } as const;
  return inTempDir<{ status: ReceiptSignatureVerifyStatus; principal: string | null }>("gxt-receipt-verify-", bad, (dir, fs, proc) =>
    Effect.gen(function* () {
      const sigPath = path.join(dir, "receipt.sig");
      yield* fs.writeAtomic(sigPath, Buffer.from(signature.signature_b64, "base64"));
      const found = yield* proc.run("ssh-keygen", ["-Y", "find-principals", "-s", sigPath, "-f", allowedSignersFile], { maxBuffer: MAX_BUFFER });
      const principals = found.status === 0 ? utf8(found.stdout).split("\n").map((l) => l.trim()).filter(Boolean) : [];
      for (const principal of principals) {
        const verify = proc.run("ssh-keygen", ["-Y", "verify", "-f", allowedSignersFile, "-I", principal, "-n", RECEIPT_SIGN_NAMESPACE, "-s", sigPath], { input: message, maxBuffer: MAX_BUFFER });
        // As in 4.x, a run that did not reach an exit code fails this principal only; the next one is tried.
        // eslint-disable-next-line no-restricted-syntax -- refusal-ok: ProcBroken is a service failure, not a refusal; 4.x read it as a non-zero status
        const status = yield* verify.pipe(Effect.map((r) => r.status), Effect.catchTag("ProcBroken", () => Effect.succeed(null)));
        if (status === 0) return { status: "good", principal } as const;
      }
      return bad;
    }),
  );
}
