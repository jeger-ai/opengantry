import path from "node:path";
import { Clock, Effect } from "effect";
import { CLI_NAME, REL_ARCHITECTURE_CREDENTIALS_DIR } from "#core/constants.js";
import { GXT_ERROR } from "#core/error-codes.js";
import { EXIT_CODE } from "#core/exit-codes.js";
import { refusal, type RefusalOf } from "#core/refusal.js";
import { type FsError, FsService } from "#git/services.js";

export type ArchitectureCredentialKind = "bearer" | "api_key" | "basic" | "custom";

export interface ArchitectureCredentialRecord {
  schema_version: "0.1.0";
  slot: string;
  kind: ArchitectureCredentialKind;
  stored_at: string;
  /** Never log or print values from this object. */
  values: Record<string, string>;
}

/** An invalid credential kind, slot, stored record or stdin payload (MSN-0457); exit 2, as the arch commands' boundary gave. */
type CredentialRefusal = RefusalOf<typeof GXT_ERROR.ARCH_CREDENTIAL_INVALID>;
type Valid<A> = Effect.Effect<A, CredentialRefusal>;
type Store<A> = Effect.Effect<A, CredentialRefusal | FsError, FsService>;
const invalid = (message: string): Effect.Effect<never, CredentialRefusal> =>
  Effect.fail(refusal(GXT_ERROR.ARCH_CREDENTIAL_INVALID, message, { exitCode: EXIT_CODE.USAGE }));

const SLOT_PATTERN = /^[a-z0-9][a-z0-9/_-]{0,63}$/;
const VALID_KINDS = new Set<ArchitectureCredentialKind>(["bearer", "api_key", "basic", "custom"]);

export function parseArchitectureCredentialKind(raw: string): Valid<ArchitectureCredentialKind> {
  if (!VALID_KINDS.has(raw as ArchitectureCredentialKind)) return invalid(`gantry arch cred: kind must be one of ${[...VALID_KINDS].join(", ")}`);
  return Effect.succeed(raw as ArchitectureCredentialKind);
}

export function validateCredentialSlot(slot: string): Valid<string> {
  const normalized = slot.trim();
  if (!SLOT_PATTERN.test(normalized)) return invalid(`${CLI_NAME} arch cred: slot must match ${SLOT_PATTERN} (e.g. architecture/confluence)`);
  return Effect.succeed(normalized);
}

function architectureCredentialsDir(repoRoot: string): string {
  return path.join(repoRoot, REL_ARCHITECTURE_CREDENTIALS_DIR.split("/").join(path.sep));
}

function architectureCredentialPath(repoRoot: string, slot: string): Valid<string> {
  return Effect.map(validateCredentialSlot(slot), (safe) => path.join(architectureCredentialsDir(repoRoot), `${safe.replace(/\//g, "__")}.json`));
}

function ensureCredentialsDir(repoRoot: string): Effect.Effect<string, FsError, FsService> {
  return Effect.gen(function* () {
    const fsys = yield* FsService;
    const dir = architectureCredentialsDir(repoRoot);
    yield* fsys.makeDirectory(dir, { mode: 0o700 });
    // eslint-disable-next-line no-restricted-syntax -- refusal-ok: best effort on platforms that restrict chmod, as before
    yield* Effect.ignore(fsys.chmod(dir, 0o700));
    return dir;
  });
}

export function listArchitectureCredentialSlots(repoRoot: string): Effect.Effect<string[], FsError, FsService> {
  return Effect.gen(function* () {
    const fsys = yield* FsService;
    const dir = architectureCredentialsDir(repoRoot);
    if ((yield* fsys.stat(dir, { follow: true })) === null) return [];
    return (yield* fsys.readDirectory(dir))
      .filter((name) => name.endsWith(".json"))
      .map((name) => name.slice(0, -".json".length).replace(/__/g, "/"))
      .sort();
  });
}

export function loadArchitectureCredential(repoRoot: string, slot: string): Store<ArchitectureCredentialRecord | null> {
  return Effect.gen(function* () {
    const fsys = yield* FsService;
    const abs = yield* architectureCredentialPath(repoRoot, slot);
    if ((yield* fsys.stat(abs, { follow: true })) === null) return null;
    const text = yield* fsys.readText(abs);
    // A file that is not JSON stays the parser's own error (a defect), as it was.
    const parsed = yield* Effect.sync(() => JSON.parse(text) as ArchitectureCredentialRecord);
    yield* validateArchitectureCredentialRecord(parsed, slot);
    return parsed;
  });
}

function validateArchitectureCredentialRecord(raw: unknown, expectedSlot?: string): Valid<ArchitectureCredentialRecord> {
  return Effect.gen(function* () {
    if (raw == null || typeof raw !== "object") return yield* invalid("architecture credential must be a JSON object");
    const o = raw as Record<string, unknown>;
    if (o.schema_version !== "0.1.0") return yield* invalid("architecture credential: unsupported schema_version");
    if (typeof o.slot !== "string") return yield* invalid("architecture credential: slot required");
    if (expectedSlot && o.slot !== expectedSlot) return yield* invalid("architecture credential: slot mismatch");
    if (typeof o.kind !== "string" || !VALID_KINDS.has(o.kind as ArchitectureCredentialKind)) return yield* invalid("architecture credential: invalid kind");
    if (typeof o.stored_at !== "string") return yield* invalid("architecture credential: stored_at required");
    if (o.values == null || typeof o.values !== "object") return yield* invalid("architecture credential: values required");
    const values: Record<string, string> = {};
    for (const [k, v] of Object.entries(o.values as Record<string, unknown>)) {
      if (typeof v !== "string" || v.length === 0) return yield* invalid(`architecture credential: values.${k} must be a non-empty string`);
      values[k] = v;
    }
    yield* validateCredentialSlot(o.slot);
    return { schema_version: "0.1.0", slot: o.slot, kind: o.kind as ArchitectureCredentialKind, stored_at: o.stored_at, values };
  });
}

/** JSON text as a value, or undefined when it does not parse. */
function jsonOf(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

function basicValues(trimmed: string): Valid<Record<string, string>> {
  const parsed = jsonOf(trimmed);
  if (parsed === undefined) return invalid('architecture credential: basic kind expects JSON {"username":"…","password":"…"} on stdin');
  if (parsed == null || typeof parsed !== "object") return invalid("architecture credential: basic kind expects JSON object on stdin");
  const o = parsed as Record<string, unknown>;
  if (typeof o.username !== "string" || typeof o.password !== "string") return invalid("architecture credential: basic kind requires username and password strings");
  return Effect.succeed({ username: o.username, password: o.password });
}

function customValues(trimmed: string): Valid<Record<string, string>> {
  const parsed = jsonOf(trimmed);
  if (parsed === undefined || parsed == null || typeof parsed !== "object") return invalid("architecture credential: custom kind expects JSON object on stdin");
  const values: Record<string, string> = {};
  for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
    if (typeof v !== "string" || v.length === 0) return invalid(`architecture credential: custom.values.${k} must be a non-empty string`);
    values[k] = v;
  }
  if (Object.keys(values).length === 0) return invalid("architecture credential: custom kind requires at least one string field");
  return Effect.succeed(values);
}

export function parseCredentialValuesFromStdin(kind: ArchitectureCredentialKind, raw: string): Valid<Record<string, string>> {
  const trimmed = raw.trim();
  if (!trimmed) return invalid("architecture credential: empty stdin");
  if (kind === "basic") return basicValues(trimmed);
  if (kind === "custom") return customValues(trimmed);
  const key = kind === "bearer" ? "token" : "api_key";
  return Effect.succeed({ [key]: trimmed });
}

/** Store a credential: the directory 0700, the file written whole at 0600 (created with that mode, then renamed). */
export function writeArchitectureCredential(repoRoot: string, slot: string, kind: ArchitectureCredentialKind, values: Record<string, string>): Store<void> {
  return Effect.gen(function* () {
    const fsys = yield* FsService;
    yield* ensureCredentialsDir(repoRoot);
    const record: ArchitectureCredentialRecord = {
      schema_version: "0.1.0",
      slot: yield* validateCredentialSlot(slot),
      kind,
      stored_at: new Date(yield* Clock.currentTimeMillis).toISOString(),
      values,
    };
    const abs = yield* architectureCredentialPath(repoRoot, slot);
    yield* fsys.writeAtomic(abs, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
  });
}

export function removeArchitectureCredential(repoRoot: string, slot: string): Store<boolean> {
  return Effect.gen(function* () {
    const fsys = yield* FsService;
    const abs = yield* architectureCredentialPath(repoRoot, slot);
    if ((yield* fsys.stat(abs, { follow: true })) === null) return false;
    yield* fsys.remove(abs);
    return true;
  });
}

/** The secret piped on stdin; a terminal refuses (never pass tokens as argv). */
export function readStdinCredentialPayload(): Effect.Effect<string, CredentialRefusal> {
  if (process.stdin.isTTY) return invalid(`${CLI_NAME} arch cred set: pipe secret on stdin (never pass tokens as argv)`);
  return Effect.callback<string, CredentialRefusal>((resume) => {
    const chunks: Buffer[] = [];
    process.stdin.on("data", (chunk: Buffer) => chunks.push(chunk));
    process.stdin.on("end", () => resume(Effect.succeed(Buffer.concat(chunks).toString("utf8"))));
    process.stdin.on("error", (e) => resume(invalid(e.message)));
  });
}
