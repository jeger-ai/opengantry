import { Data } from "effect";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { GANTRY_STATE_HOME_REL } from "#core/secret-paths.js";
import { fromPosix } from "#core/posix-path.js";
import { CLI_NAME } from "#core/constants.js";
import { canonicalJson } from "#core/canonical-json.js";
import { gitRun } from "#git/git.js";
import { DEFAULT_GATE_ADAPTER, isGateAdapterId, type GateAdapterId } from "#core/gate-adapter.js";
import { type MissionContract } from "#core/contract-types.js";
import { contractSha256, normalizeContract } from "./contract/contract-hash.js";

const DRAFT_TOKEN_TTL_SECONDS_DEFAULT = 600;
const DRAFT_TOKEN_TTL_SECONDS_MIN = 120;
const DRAFT_TOKEN_TTL_SECONDS_MAX = 1800;
/** Where the key lived before MSN-0381: readable by the agent's own user, so its presence refuses. */
const DRAFT_TOKEN_LEGACY_KEY_REL = ".gitagent/foreman/DRAFT_TOKEN.key";
const DRAFT_TOKEN_STATE_FILE = "draft-token.json";
const LOCK_WAIT_MS = 2000;

import type { InterrogationRow } from "#core/interrogation.js";

interface DraftLegislationPayload {
  v: 2 | 3;
  draft_id: string;
  iat: number;
  exp: number;
  repo_fingerprint: string;
  title: string;
  msn_id: string;
  skill_key: string;
  gate_command: string;
  gate_success_substring?: string;
  /** Present only when not `generic` (ADR-0041). */
  gate_adapter?: GateAdapterId;
  interrogation: InterrogationRow[];
  interrogation_sha256: string;
  declared_paths: string[];
  /** v3: Planner-sealed cage. */
  contract?: MissionContract;
  contract_sha256?: string;
}

type DraftTokenErrorCode =
  | "TOKEN_MALFORMED"
  | "TOKEN_SIGNATURE_INVALID"
  | "TOKEN_EXPIRED"
  | "TOKEN_REPO_MISMATCH"
  | "TOKEN_REPLAYED"
  | "TOKEN_KEY_MISSING"
  | "TOKEN_LEGACY_KEY"
  | "TOKEN_STATE_INVALID"
  | "TOKEN_STATE_LOCKED";

/**
 * A draft token the tools refuse, with the MCP code and retryable flag the draft and execute tools return (MSN-0465:
 * a tagged error, not an Error subclass; the TOKEN_* codes are MCP codes, not GXT refusal codes).
 */
export class DraftTokenRefused extends Data.TaggedError("DraftTokenRefused")<{
  readonly code: DraftTokenErrorCode;
  readonly message: string;
  readonly retryable: boolean;
}> {}

function tokenRefused(code: DraftTokenErrorCode, message: string, retryable = true): DraftTokenRefused {
  return new DraftTokenRefused({ code, message, retryable });
}

function base64UrlEncode(buf: Buffer): string {
  return buf.toString("base64url");
}

function base64UrlDecode(raw: string): Buffer {
  return Buffer.from(raw, "base64url");
}
function computeRepoFingerprint(root: string): string {
  const absRoot = path.resolve(root);
  const head = gitRun(absRoot, ["rev-parse", "HEAD"]);
  const toplevel = gitRun(absRoot, ["rev-parse", "--show-toplevel"]);
  const headHash = head.ok ? head.stdout.trim() : "no-head";
  const top = toplevel.ok ? path.resolve(toplevel.stdout.trim()) : absRoot;
  return crypto.createHash("sha256").update(`${top}\0${headHash}`).digest("hex");
}

/** Per-user state: the HMAC key and the consumed draft ids, in one file outside every repository (MSN-0381). */
interface DraftTokenState {
  v: 1;
  key: string;
  used: { id: string; exp: number }[];
}

const stateError = (message: string, retryable = false): DraftTokenRefused =>
  tokenRefused("TOKEN_STATE_INVALID", `${CLI_NAME} draft token state: ${message}`, retryable);
/** The physical path, also for a dir that does not exist yet: the nearest existing ancestor resolved, the rest appended. */
function physicalPath(p: string): string {
  const missing: string[] = [];
  for (let cur = path.resolve(p); ; cur = path.dirname(cur)) {
    if (fs.existsSync(cur)) return path.join(fs.realpathSync(cur), ...missing);
    if (path.dirname(cur) === cur) return path.resolve(p);
    missing.unshift(path.basename(cur));
  }
}

/** `~/.opengantry/draft-token.json` (dir: `GANTRY_STATE_DIR`), which `gantry cage policy` denies; never inside the repository. */
function statePath(root: string): string {
  const configured = process.env.GANTRY_STATE_DIR?.trim() || path.join(os.homedir(), GANTRY_STATE_HOME_REL);
  if (!path.isAbsolute(configured)) throw stateError("the state dir must be an absolute path");
  const dir = physicalPath(configured);
  const rel = path.relative(physicalPath(root), dir);
  const outside = rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel);
  if (!outside) throw stateError("the state dir is inside the repository, where the agent can read the key");
  return path.join(dir, DRAFT_TOKEN_STATE_FILE);
}

/** An agent-readable key in the repository is never trusted: refuse until the operator deletes it. */
function assertNoLegacyKey(root: string): void {
  if (!fs.existsSync(path.join(root, fromPosix(DRAFT_TOKEN_LEGACY_KEY_REL)))) return;
  const message = `${CLI_NAME} draft token: ${DRAFT_TOKEN_LEGACY_KEY_REL} is readable by the agent and no longer trusted; delete it. The key now lives in ~/${GANTRY_STATE_HOME_REL}; drafts signed with the old key are refused.`;
  throw tokenRefused("TOKEN_LEGACY_KEY", message, false);
}

/** Missing is null (draft mints a key); unreadable or malformed refuses, so a damaged ledger never reads as empty. */
function readState(file: string): DraftTokenState | null {
  if (!fs.existsSync(file)) return null;
  let raw: Partial<DraftTokenState> = {};
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
    if (parsed && typeof parsed === "object") raw = parsed as Partial<DraftTokenState>;
  } catch {
    /* malformed: refused below */
  }
  const usedOk = Array.isArray(raw.used) && raw.used.every((u) => typeof u?.id === "string" && Number.isInteger(u.exp));
  if (raw.v !== 1 || typeof raw.key !== "string" || base64UrlDecode(raw.key).length < 32 || !usedOk) {
    throw stateError("malformed; delete it to rotate the key (outstanding drafts are then refused)");
  }
  return raw as DraftTokenState;
}

const readOwner = (file: string): string | null => {
  try {
    return fs.readFileSync(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
};
const sleep = (ms: number): void => void Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const lockUnclear = (): DraftTokenRefused => stateError("lock ownership is unclear (the lock file was removed or replaced while held); retry", true);

/**
 * A lock file with a unique owner token, created exclusively. There is no stale-lock takeover (review round 2): Node has
 * no portable OS file lock, so any takeover lets a paused holder resume and write over its successor. The consumer is
 * human-paced, so an existing lock waits briefly and then refuses; a crashed process's lock is removed by the operator.
 */
function acquireLock(lock: string, owner: string): void {
  for (const deadline = Date.now() + LOCK_WAIT_MS; ; sleep(25)) {
    try {
      fs.writeFileSync(lock, owner, { flag: "wx", mode: 0o600 });
      return;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    }
    if (Date.now() > deadline) {
      const message = `${CLI_NAME} draft token state: locked: ${lock} exists. Another gantry process holds it, or one crashed holding it; delete it only if no gantry process is running.`;
      throw tokenRefused("TOKEN_STATE_LOCKED", message, true);
    }
  }
}

/** Remove the lock only while it still holds this owner; a lock someone else holds is left in place. */
function releaseLock(lock: string, owner: string): void {
  if (readOwner(lock) !== owner) throw lockUnclear();
  fs.rmSync(lock);
}

/** Write to a temporary file, fsync it, then rename it over the state. */
function writeDurably(file: string, tmp: string, text: string): void {
  try {
    const fd = fs.openSync(tmp, "w", 0o600);
    try {
      fs.writeFileSync(fd, text);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, file);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

/**
 * Read-modify-write under an owned lock file, then an atomic rename. While the lock exists nobody else gets past
 * acquireLock and only its owner removes it, so no two calls ever hold it at once: no lost consume, no second key.
 */
function withState<T>(root: string, fn: (state: DraftTokenState | null, write: (next: DraftTokenState) => void) => T): T {
  assertNoLegacyKey(root);
  const file = statePath(root);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const lock = `${file}.lock`;
  const token = crypto.randomUUID();
  const owner = `${JSON.stringify({ token, pid: process.pid })}\n`;
  acquireLock(lock, owner);
  let result: T;
  try {
    result = fn(readState(file), (next) => {
      // Defence in depth: a lock removed by hand while held means another call may be in; write nothing.
      if (readOwner(lock) !== owner) throw lockUnclear();
      writeDurably(file, `${file}.${token}.tmp`, `${JSON.stringify(next)}\n`);
    });
  } catch (err) {
    try {
      releaseLock(lock, owner);
    } catch (releaseErr) {
      // Never mask the original error: attach the release failure and report it.
      if (err instanceof Error) Object.assign(err, { lockReleaseError: releaseErr });
      process.stderr.write(`${CLI_NAME} draft token state: lock release failed: ${String(releaseErr)}\n`);
    }
    throw err;
  }
  releaseLock(lock, owner);
  return result;
}

function ensureDraftTokenKey(root: string): Buffer {
  return withState(root, (state, write) => {
    if (state) return base64UrlDecode(state.key);
    const key = crypto.randomBytes(32);
    write({ v: 1, key: base64UrlEncode(key), used: [] });
    return key;
  });
}

function signPayload(payload: DraftLegislationPayload, key: Buffer): string {
  const body = canonicalJson(payload);
  return base64UrlEncode(crypto.createHmac("sha256", key).update(body, "utf8").digest());
}

export function createDraftToken(
  root: string,
  input: Omit<DraftLegislationPayload, "v" | "draft_id" | "iat" | "exp" | "repo_fingerprint"> & {
    ttlSeconds?: number;
  },
): { draft_token: string; payload: DraftLegislationPayload; expires_at: string } {
  const ttlRaw = input.ttlSeconds ?? DRAFT_TOKEN_TTL_SECONDS_DEFAULT;
  const ttl = Math.min(
    DRAFT_TOKEN_TTL_SECONDS_MAX,
    Math.max(DRAFT_TOKEN_TTL_SECONDS_MIN, ttlRaw),
  );
  const now = Math.floor(Date.now() / 1000);
  const contract = input.contract ? normalizeContract(input.contract) : undefined;
  const payload: DraftLegislationPayload = {
    v: 3,
    draft_id: crypto.randomUUID(),
    iat: now,
    exp: now + ttl,
    repo_fingerprint: computeRepoFingerprint(root),
    title: input.title.trim(),
    msn_id: input.msn_id.trim(),
    skill_key: input.skill_key.trim(),
    gate_command: input.gate_command.trim(),
    interrogation: input.interrogation,
    interrogation_sha256: input.interrogation_sha256,
    declared_paths: input.declared_paths,
  };
  if (input.gate_success_substring?.trim()) {
    payload.gate_success_substring = input.gate_success_substring.trim();
  }
  if (input.gate_adapter !== undefined && input.gate_adapter !== DEFAULT_GATE_ADAPTER) {
    payload.gate_adapter = input.gate_adapter;
  }
  if (contract) {
    payload.contract = contract;
    payload.contract_sha256 = contractSha256(contract);
  }

  const key = ensureDraftTokenKey(root);
  const encoded = base64UrlEncode(Buffer.from(canonicalJson(payload), "utf8"));
  const signature = signPayload(payload, key);
  return {
    draft_token: `${encoded}.${signature}`,
    payload,
    expires_at: new Date(payload.exp * 1000).toISOString(),
  };
}

const SHA256_HEX = /^[a-f0-9]{64}$/;

function assertDraftPayloadShape(payload: DraftLegislationPayload): void {
  if (!SHA256_HEX.test(payload.interrogation_sha256)) {
    throw tokenRefused(
      "TOKEN_MALFORMED",
      `${CLI_NAME} draft token interrogation_sha256 must be 64 hex chars`,
      false,
    );
  }
  if (!Array.isArray(payload.interrogation)) {
    throw tokenRefused("TOKEN_MALFORMED", `${CLI_NAME} draft token interrogation must be an array`, false);
  }
  if (!Array.isArray(payload.declared_paths)) {
    throw tokenRefused(
      "TOKEN_MALFORMED",
      `${CLI_NAME} draft token declared_paths must be an array`,
      false,
    );
  }
  if (payload.gate_adapter !== undefined && !isGateAdapterId(payload.gate_adapter)) {
    throw tokenRefused(
      "TOKEN_MALFORMED",
      `${CLI_NAME} draft token gate_adapter must be generic|eslint|tsc`,
      false,
    );
  }
  if (payload.v === 2 && (payload.contract !== undefined || payload.contract_sha256 !== undefined)) {
    throw tokenRefused("TOKEN_MALFORMED", `${CLI_NAME} draft token v2 cannot carry a contract (require v3)`, false);
  }
  if (payload.v === 3 && payload.contract) {
    const expected = contractSha256(normalizeContract(payload.contract));
    if (payload.contract_sha256 !== expected) {
      throw tokenRefused("TOKEN_MALFORMED", `${CLI_NAME} draft token contract_sha256 does not match contract`, false);
    }
  }
}

export function verifyDraftToken(root: string, draftToken: string, options?: { consume?: boolean }): DraftLegislationPayload {
  const parts = draftToken.trim().split(".");
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    throw tokenRefused("TOKEN_MALFORMED", `${CLI_NAME} draft token malformed`, true);
  }

  let payloadRaw: string;
  try {
    payloadRaw = base64UrlDecode(parts[0]).toString("utf8");
  } catch {
    throw tokenRefused("TOKEN_MALFORMED", `${CLI_NAME} draft token payload decode failed`, true);
  }

  let payload: DraftLegislationPayload;
  try {
    payload = JSON.parse(payloadRaw) as DraftLegislationPayload;
  } catch {
    throw tokenRefused("TOKEN_MALFORMED", `${CLI_NAME} draft token payload JSON invalid`, true);
  }

  if (payload.v !== 2 && payload.v !== 3) {
    throw tokenRefused("TOKEN_MALFORMED", `${CLI_NAME} draft token version unsupported (require v2 or v3)`, false);
  }

  assertDraftPayloadShape(payload);

  return withState(root, (state, write) => {
    if (!state) {
      throw tokenRefused("TOKEN_KEY_MISSING", `${CLI_NAME} draft token key missing in ~/${GANTRY_STATE_HOME_REL}; re-run gxt_draft_legislation`, false);
    }
    const expectedSig = signPayload(payload, base64UrlDecode(state.key));
    const expectedBuf = Buffer.from(expectedSig, "utf8");
    const providedBuf = Buffer.from(parts[1]!, "utf8");
    if (expectedBuf.length !== providedBuf.length || !crypto.timingSafeEqual(expectedBuf, providedBuf)) {
      throw tokenRefused("TOKEN_SIGNATURE_INVALID", `${CLI_NAME} draft token signature invalid`, true);
    }

    const now = Math.floor(Date.now() / 1000);
    if (payload.exp < now) {
      throw tokenRefused("TOKEN_EXPIRED", `${CLI_NAME} draft token expired; re-run gxt_draft_legislation`, true);
    }

    const fingerprint = computeRepoFingerprint(root);
    if (payload.repo_fingerprint !== fingerprint) {
      throw tokenRefused(
        "TOKEN_REPO_MISMATCH",
        `${CLI_NAME} draft token was issued for a different repository state`,
        true,
      );
    }

    if (state.used.some((u) => u.id === payload.draft_id)) {
      throw tokenRefused("TOKEN_REPLAYED", `${CLI_NAME} draft token already executed`, true);
    }

    if (options?.consume !== false) {
      // An expired id can never verify again, so only expired entries are dropped.
      const used = [...state.used.filter((u) => u.exp >= now), { id: payload.draft_id, exp: payload.exp }];
      write({ ...state, used });
    }
    return payload;
  });
}
