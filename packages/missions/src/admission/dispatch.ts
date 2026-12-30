/**
 * The broker's first dispatchers (ADR-0063 decision 5, ADM04; issue #356 slice 3), Linux only. Each one has two steps:
 * `check` opens and holds the handles it verified (before the dispatch intent is journaled), and `run` performs the
 * effect through those handles, never through a path string resolved again.
 *
 * Node has no `openat` or `fexecve`. On Linux `/proc/self/fd/<n>` is the held object itself, so
 * - `/proc/self/fd/<dir>/<name>` resolves `<name>` inside the held directory (the `openat` equivalent), and
 * - executing `/proc/self/fd/3` runs the object passed as the child's fd 3. Holding an inode does not freeze its
 *   content, so `process.spawn` runs a broker-private copy: the verified bytes written to a 0500 file in the broker's
 *   own directory, re-hashed through the copy's own fd, executed through that fd and deleted after the process ends.
 *
 * A policy can bind an executable digest; its arguments still need to be safe for the chosen program.
 *
 * Residual races (documented, not hidden): see `docs/reference/admission-broker.md`.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Effect, Schema, Stream } from "effect";
import { admissionDigest } from "#core/admission.js";
import { type FsService, type ProcHandle, ProcService } from "#git/services.js";
import type { AdmissionRequest } from "#core/schemas/admission-schema.js";

type WriteRequest = Extract<AdmissionRequest, { kind: "workspace.write" }>;
type SpawnRequest = Extract<AdmissionRequest, { kind: "process.spawn" }>;
type FileRef = WriteRequest["resourceIdentity"]["parent"];

/** What a dispatch observed. `unknown` is only for an effect that may or may not have happened. */
export interface DispatchOutcome {
  state: "confirmed" | "failed" | "unknown";
  ambiguity: "crash" | "timeout" | "lost-acknowledgement" | null;
  /** Digest of what was observed (written content, exit status and output); never the raw bytes. */
  evidenceDigest: string | null;
  detail: string;
  result: Record<string, string | number | null>;
}

/**
 * A dispatch that passed its checks: `run` performs the effect after the intent is journaled. `intentEvidence`, when
 * set, is a digest the `dispatch-intent` record binds (its `provenance.evidenceDigest`), fsynced before `run` starts.
 */
export type DispatchCheck =
  | { ok: true; run: Effect.Effect<DispatchOutcome, never, ProcService | FsService>; release: Effect.Effect<void>; intentEvidence?: string }
  | { ok: false; detail: string };

const MAX_CONTENT_BYTES = 768 * 1024;
const MAX_EXECUTABLE_BYTES = 512 * 1024 * 1024;
const MAX_OUTPUT_BYTES = 1024 * 1024;

/** The raw arguments of each family the broker dispatches; `argsDigest` is the digest of exactly this value. */
// MSN-0440 (S2.8): Effect Schema; decode with decodeStrict (#core/schemas/issues.js), unknown keys refused.
const noNul = Schema.isPattern(/^[^\0]*$/u);
export const brokerArgsSchemas = {
  "workspace.write": Schema.Struct({
    contentBase64: Schema.String.check(Schema.isMaxLength(Math.ceil(MAX_CONTENT_BYTES / 3) * 4), Schema.isPattern(/^[A-Za-z0-9+/]*={0,2}$/u)),
  }),
  "process.spawn": Schema.Struct({
    argv: Schema.Array(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4096), noNul)).check(Schema.isMinLength(1), Schema.isMaxLength(256)),
    env: Schema.Record(Schema.String.check(Schema.isPattern(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/u)), Schema.String.check(Schema.isMaxLength(8192), noNul)),
  }),
} as const;
type BrokerArgs<K extends keyof typeof brokerArgsSchemas> = (typeof brokerArgsSchemas)[K]["Type"];

/** The environment names a spawned process may receive; nothing is inherited from the broker. */
export const BROKER_SPAWN_ENV_ALLOWLIST: readonly string[] = ["HOME", "LANG", "LC_ALL", "PATH", "TMPDIR", "TZ", "USER"];

/** The digest a `process.spawn` request binds as `environmentAllowlistDigest`: the sorted names it passes. */
export const environmentNamesDigest = (env: Record<string, string>): string => admissionDigest(Object.keys(env).sort());

const C = fs.constants;
const errCode = (err: unknown): string => (err as NodeJS.ErrnoException).code ?? String(err);
const fdPath = (fd: number, name?: string): string => (name === undefined ? `/proc/self/fd/${fd}` : `/proc/self/fd/${fd}/${name}`);
const sha256 = (buf: Buffer): string => crypto.createHash("sha256").update(buf).digest("hex");

function closeQuietly(fd: number | null): void {
  if (fd === null) return;
  try {
    fs.closeSync(fd);
  } catch {
    /* already closed */
  }
}

/** The held object is the canonical path the request named, with the identity it named (no symlinked ancestor). */
function heldMatches(fd: number, ref: FileRef): string | null {
  if (ref.identity === null || ref.identity.scheme !== "posix") return "the request names no POSIX file identity";
  const st = fs.fstatSync(fd, { bigint: true });
  if (String(st.dev) !== ref.identity.device || String(st.ino) !== ref.identity.inode) return `${ref.path}: device/inode differ from the request`;
  const actual = fs.readlinkSync(fdPath(fd));
  if (actual !== ref.path) return `${ref.path}: the held object is at ${actual}`;
  return null;
}

/** Open a directory without following a final symlink and check it against the request. */
function holdDirectory(ref: FileRef): { fd: number } | { detail: string } {
  let fd: number | null = null;
  try {
    fd = fs.openSync(ref.path, C.O_RDONLY | C.O_DIRECTORY | C.O_NOFOLLOW);
    const mismatch = heldMatches(fd, ref);
    if (mismatch !== null) {
      closeQuietly(fd);
      return { detail: mismatch };
    }
    return { fd };
  } catch (err) {
    closeQuietly(fd);
    return { detail: `${ref.path}: ${errCode(err)}` };
  }
}

function readHeld(fd: number, max: number): Buffer | null {
  const size = Number(fs.fstatSync(fd).size);
  if (size > max) return null;
  const buf = Buffer.alloc(size);
  let off = 0;
  while (off < size) {
    const n = fs.readSync(fd, buf, off, size - off, off);
    if (n === 0) break;
    off += n;
  }
  return off === size ? buf : null;
}

const failed = (detail: string, result: DispatchOutcome["result"] = {}): DispatchOutcome => ({ state: "failed", ambiguity: null, evidenceDigest: null, detail, result });

/** The syscalls a write dispatch makes after its first mutation; a test seam for failures there. */
export interface WriteIo {
  writeSync: (fd: number, buf: Buffer, offset: number, length: number) => number;
  fsyncSync: (fd: number) => void;
  renameSync?: (from: string, to: string) => void;
}
const realIo: WriteIo = { writeSync: (fd, buf, off, len) => fs.writeSync(fd, buf, off, len), fsyncSync: (fd) => fs.fsyncSync(fd) };

/** Set once the target may have changed: from then on an error is `unknown`, never `failed` (a retry could duplicate). */
interface Mutation {
  started: boolean;
}

function writeAll(fd: number, content: Buffer, io: WriteIo): void {
  let off = 0;
  while (off < content.length) {
    const n = io.writeSync(fd, content, off, content.length - off);
    if (n <= 0) throw Object.assign(new Error(`short write: ${off} of ${content.length} bytes`), { code: "ESHORTWRITE" });
    off += n;
  }
}

/** Create `<name>` exclusively in the held directory (`priorContentDigest: "absent"`). The `O_CREAT` open is the mutation. */
function createIn(dirFd: number, name: string, content: Buffer, io: WriteIo, m: Mutation): void {
  const fd = fs.openSync(fdPath(dirFd, name), C.O_WRONLY | C.O_CREAT | C.O_EXCL | C.O_NOFOLLOW, 0o644);
  m.started = true;
  try {
    writeAll(fd, content, io);
    io.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

/** The target still is the file that was checked: same device and inode, and the same content digest. */
function targetUnchanged(dirFd: number, name: string, expected: { dev: bigint; ino: bigint; digest: string }): boolean {
  let fd: number | null = null;
  try {
    fd = fs.openSync(fdPath(dirFd, name), C.O_RDONLY | C.O_NOFOLLOW);
    const st = fs.fstatSync(fd, { bigint: true });
    if (!st.isFile() || st.dev !== expected.dev || st.ino !== expected.ino) return false;
    const buf = readHeld(fd, MAX_CONTENT_BYTES * 64);
    return buf !== null && sha256(buf) === expected.digest;
  } catch {
    return false;
  } finally {
    closeQuietly(fd);
  }
}

/**
 * Replace `<name>` in the held directory with a new file, renamed over it after the target is re-checked (identity and
 * content digest). The temporary file is not the target: the rename is the mutation.
 */
function replaceIn(dirFd: number, name: string, content: Buffer, expected: { dev: bigint; ino: bigint; digest: string }, io: WriteIo, m: Mutation): void {
  const tmp = `.${name}.og-${crypto.randomBytes(6).toString("hex")}.tmp`;
  const fd = fs.openSync(fdPath(dirFd, tmp), C.O_WRONLY | C.O_CREAT | C.O_EXCL | C.O_NOFOLLOW, 0o644);
  try {
    try {
      writeAll(fd, content, io);
      io.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    if (!targetUnchanged(dirFd, name, expected)) throw new Error("the target changed after it was checked");
  } catch (err) {
    fs.rmSync(fdPath(dirFd, tmp), { force: true });
    throw err;
  }
  // rename never follows a symlink at the target name, and both names resolve inside the held directory.
  m.started = true;
  try {
    (io.renameSync ?? fs.renameSync)(fdPath(dirFd, tmp), fdPath(dirFd, name));
  } catch (err) {
    // Best effort: a failed rename leaves the temporary file, which is not the target.
    try {
      fs.rmSync(fdPath(dirFd, tmp), { force: true });
    } catch {
      /* left for the operator */
    }
    throw err;
  }
}

/**
 * `workspace.write`: hold the parent directory (O_NOFOLLOW, device/inode and path checked), refuse a symlink or a
 * non-regular file in the final component, check the prior content digest (or absence), then write relative to the
 * held directory.
 */
export function checkWorkspaceWrite(request: WriteRequest, args: BrokerArgs<"workspace.write">, io: WriteIo = realIo): DispatchCheck {
  const res = request.resourceIdentity;
  const name = path.posix.basename(res.path);
  if (path.posix.dirname(res.path) !== res.parent.path) return { ok: false, detail: "the parent is not the directory of the path" };
  const content = Buffer.from(args.contentBase64, "base64");
  const dir = holdDirectory(res.parent);
  if ("detail" in dir) return { ok: false, detail: dir.detail };
  const dirFd = dir.fd;
  const refuse = (detail: string): DispatchCheck => {
    closeQuietly(dirFd);
    return { ok: false, detail };
  };
  let prior: { dev: bigint; ino: bigint; digest: string } | null = null;
  try {
    const st = fs.lstatSync(fdPath(dirFd, name), { bigint: true, throwIfNoEntry: false }) ?? null;
    if (st !== null && st.isSymbolicLink()) return refuse(`${res.path} is a symlink`);
    if (st !== null && !st.isFile()) return refuse(`${res.path} is not a regular file`);
    if (res.priorContentDigest === "absent") {
      if (st !== null) return refuse(`${res.path} exists; the request expected it absent`);
    } else {
      if (st === null) return refuse(`${res.path} is absent; the request expected content`);
      const fd = fs.openSync(fdPath(dirFd, name), C.O_RDONLY | C.O_NOFOLLOW);
      try {
        const fst = fs.fstatSync(fd, { bigint: true });
        const buf = readHeld(fd, MAX_CONTENT_BYTES * 64);
        if (buf === null || sha256(buf) !== res.priorContentDigest) return refuse(`${res.path}: the prior content digest differs`);
        prior = { dev: fst.dev, ino: fst.ino, digest: res.priorContentDigest };
      } finally {
        fs.closeSync(fd);
      }
    }
  } catch (err) {
    return refuse(`${res.path}: ${errCode(err)}`);
  }
  // MSN-0455 (#400 S3.4c): run and release are Effects; the held-fd writes stay node:fs (the openat equivalent).
  const run = Effect.sync((): DispatchOutcome => {
    const mutation: Mutation = { started: false };
    try {
      if (prior === null) createIn(dirFd, name, content, io, mutation);
      else replaceIn(dirFd, name, content, prior, io, mutation);
      io.fsyncSync(dirFd);
    } catch (err) {
      const why = `${res.path}: ${err instanceof Error && !("code" in err) ? err.message : errCode(err)}`;
      // Before the first mutating syscall nothing changed: `failed`, and a new attempt may retry. After it the file may
      // be created, partly written or replaced without being durable: `unknown`, which blocks a retry until reconciled.
      if (!mutation.started) return failed(why);
      return { state: "unknown", ambiguity: "lost-acknowledgement", evidenceDigest: null, detail: `${why} (after the target was mutated)`, result: {} };
    }
    const digest = sha256(content);
    return { state: "confirmed", ambiguity: null, evidenceDigest: digest, detail: `wrote ${content.length} bytes`, result: { contentDigest: digest, bytes: content.length } };
  });
  return { ok: true, run, release: Effect.sync(() => closeQuietly(dirFd)) };
}

/** The broker's private directory: a real directory, owned by this user, 0700. Anything else refuses. */
function checkPrivateDir(dir: string): string | null {
  try {
    const st = fs.lstatSync(dir);
    if (!st.isDirectory() || st.uid !== process.getuid?.() || (st.mode & 0o077) !== 0) return `the broker's private directory ${dir} must be a directory owned by this user with mode 0700`;
    return null;
  } catch (err) {
    return `the broker's private directory ${dir}: ${errCode(err)}`;
  }
}

/** Copy into a fresh private directory, reopen read-only and recheck the digest. Only the FD identifies the workload. */
function privateCopy(buf: Buffer, digest: string, privateDir: string, name: string): { fd: number; remove: () => void } | { detail: string } {
  const problem = checkPrivateDir(privateDir);
  if (problem !== null) return { detail: problem };
  const dir = path.join(privateDir, crypto.randomBytes(12).toString("hex"));
  const remove = (): void => fs.rmSync(dir, { recursive: true, force: true });
  let fd: number | null = null;
  try {
    fs.mkdirSync(dir, { mode: 0o700 });
    const file = path.join(dir, name);
    const w = fs.openSync(file, C.O_WRONLY | C.O_CREAT | C.O_EXCL | C.O_NOFOLLOW, 0o500);
    try {
      writeAll(w, buf, realIo);
    } finally {
      fs.closeSync(w);
    }
    fd = fs.openSync(file, C.O_RDONLY | C.O_NOFOLLOW);
    const copy = readHeld(fd, MAX_EXECUTABLE_BYTES);
    if (copy === null || sha256(copy) !== digest) throw Object.assign(new Error("digest"), { code: "the copy does not match the verified digest" });
    return { fd, remove };
  } catch (err) {
    closeQuietly(fd);
    remove();
    return { detail: `the broker-private copy of the executable: ${errCode(err)}` };
  }
}

/** Verify the held file's identity and digest before copying its bytes. */
function holdExecutable(res: SpawnRequest["resourceIdentity"], privateDir: string): { fd: number; remove: () => void } | { detail: string } {
  let fd: number | null = null;
  try {
    fd = fs.openSync(res.executable.path, C.O_RDONLY | C.O_NOFOLLOW | C.O_NONBLOCK);
    const st = fs.fstatSync(fd);
    const mismatch = !st.isFile() ? `${res.executable.path} is not a regular file` : (st.mode & 0o111) === 0 ? `${res.executable.path} is not executable` : heldMatches(fd, res.executable);
    const buf = mismatch === null ? readHeld(fd, MAX_EXECUTABLE_BYTES) : null;
    const problem = mismatch ?? (buf === null || sha256(buf) !== res.executableDigest ? `${res.executable.path}: the executable digest differs` : null);
    closeQuietly(fd);
    if (problem !== null) return { detail: problem };
    return privateCopy(buf!, res.executableDigest, privateDir, path.basename(res.executable.path));
  } catch (err) {
    closeQuietly(fd);
    return { detail: `${res.executable.path}: ${errCode(err)}` };
  }
}

function collect(stream: ProcHandle["stdout"], sink: { hash: crypto.Hash; bytes: number }) {
  return Stream.runForEach(stream, (chunk) =>
    Effect.sync(() => {
      sink.bytes += chunk.length;
      if (sink.bytes <= MAX_OUTPUT_BYTES) sink.hash.update(chunk);
    }),
  );
}

// The private status pipe is never inherited by the workload. Node's spawn result distinguishes
// an exec error from a started workload exiting 127, including a script with a missing interpreter.
const SCOPED_SPAWN_BOOTSTRAP = `
  const fs = require("node:fs");
  fs.writeFileSync(5, "0"); fs.closeSync(5);
  fs.writeFileSync(6, "J");
  const [argv0, ...argv] = process.argv.slice(1);
  const env = JSON.parse(fs.readFileSync(0, "utf8"));
  const r = require("node:child_process").spawnSync("/proc/self/fd/3", argv, {
    argv0, env, stdio: ["ignore", 1, 2, 3, 4]
  });
  fs.writeFileSync(6, r.error ? "E" + r.error.code : r.signal ? "S" + r.signal : "C" + r.status);
`;

/** Each dispatch owns a fresh leaf beneath the broker's delegated cgroup v2 directory. */
function openDescendantScope(privateDir: string) {
  let leaf: string | undefined;
  try {
    const entry = fs.readFileSync("/proc/self/cgroup", "utf8").split("\n").find((line) => line.startsWith("0::/"));
    if (!entry) return null;
    const parent = path.join("/sys/fs/cgroup", entry.slice(3));
    if (fs.statfsSync(parent).type !== 0x63677270) return null;
    leaf = fs.mkdtempSync(path.join(parent, "gantry-spawn-"));
    fs.accessSync(path.join(leaf, "cgroup.kill"), fs.constants.W_OK);
  } catch {
    if (leaf) fs.rmdirSync(leaf);
    return null;
  }
  const marker = path.join(privateDir, path.basename(leaf));
  try {
    const identity = fs.statSync(leaf, { bigint: true });
    const boot = fs.readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
    // Publish the complete ownership record before any child can join.
    fs.writeFileSync(marker + ".tmp", JSON.stringify([boot, leaf, String(identity.dev), String(identity.ino)]), { flag: "wx", mode: 0o600 });
    fs.renameSync(marker + ".tmp", marker);
    return { leaf, marker, membership: fs.openSync(path.join(leaf, "cgroup.procs"), "w") };
  } catch (error) {
    fs.rmdirSync(leaf);
    throw error;
  }
}

function removeScopeTree(dir: string, removalPath = dir): void {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const child = path.join(dir, entry.name);
    removeScopeTree(child);
  }
  fs.rmdirSync(removalPath);
}

/** Removing the empty leaf completes cleanup and prevents any later entry into it. */
function stopDescendantScope(leaf: string, held = leaf): Effect.Effect<boolean> {
  // The cgroup files are kernel interfaces read through node:fs; a 10 ms wait between polls, on Clock.
  const step = (): "empty" | "populated" | "failed" => {
    try {
      if (!/^populated 0$/m.test(fs.readFileSync(path.join(held, "cgroup.events"), "utf8"))) return "populated";
      removeScopeTree(held, leaf);
      return "empty";
    } catch {
      // Missing delegation, unreadable evidence and concurrent removal cannot attest cleanup.
      return "failed";
    }
  };
  return Effect.gen(function* () {
    try {
      fs.writeFileSync(path.join(held, "cgroup.kill"), "1");
    } catch {
      return false;
    }
    for (let attempt = 0; attempt < 100; attempt++) {
      const seen = step();
      if (seen !== "populated") return seen === "empty";
      yield* Effect.sleep("10 millis");
    }
    return false;
  });
}

/** Called under both broker locks, before replacing the previous private exec directory. */
export function recoverDescendantScopes(dir: string): Effect.Effect<void, Error> {
  return Effect.gen(function* () {
    if (!fs.lstatSync(dir, { throwIfNoEntry: false })) return;
    const problem = checkPrivateDir(dir);
    if (problem) return yield* Effect.fail(new Error(problem));
    for (const name of fs.readdirSync(dir).filter(entry => /^gantry-spawn-[a-zA-Z0-9]{6}$/.test(entry))) {
      const digits = Schema.String.check(Schema.isPattern(/^\d+$/u));
      const [boot, leaf, device, inode] = Schema.decodeUnknownSync(Schema.Tuple([Schema.String.check(Schema.isUUID()), Schema.String, digits, digits]))(
        JSON.parse(fs.readFileSync(path.join(dir, name), "utf8")),
      );
      if (boot !== fs.readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim()) continue;
      if (!leaf.startsWith("/sys/fs/cgroup/") || path.resolve(leaf) !== leaf || path.basename(leaf) !== name) {
        return yield* Effect.fail(new Error("invalid recorded descendant scope"));
      }
      const directory = holdDirectory({ path: leaf, identity: { scheme: "posix", device, inode } });
      if ("detail" in directory) {
        if (!fs.lstatSync(leaf, { throwIfNoEntry: false })) continue;
        return yield* Effect.fail(new Error(directory.detail));
      }
      const held = fdPath(directory.fd);
      const stopped = yield* Effect.ensuring( // a finally would not run when a yield fails
        Effect.suspend(() => fs.statfsSync(held).type === 0x63677270 ? stopDescendantScope(leaf, held) : Effect.succeed(false)),
        Effect.sync(() => closeQuietly(directory.fd)),
      );
      if (!stopped) return yield* Effect.fail(new Error("cannot confirm cleanup of recorded descendant scope"));
    }
  });
}

/** The workload's process group under the caller's Scope (MSN-0439, S2.7): closing it SIGTERMs, then SIGKILLs, the group. */
function launchWorkload(args: BrokerArgs<"process.spawn">, exeFd: number, cwdFd: number, scope: ReturnType<typeof openDescendantScope>) {
  const argv = scope ? ["-e", SCOPED_SPAWN_BOOTSTRAP, "--", ...args.argv] : args.argv.slice(1);
  return Effect.flatMap(Effect.service(ProcService), (p) =>
    p.spawnScoped(scope ? process.execPath : "/proc/self/fd/3", argv, {
      argv0: scope ? process.execPath : args.argv[0],
      cwd: "/proc/self/fd/4",
      env: scope ? {} : { ...args.env },
      ...(scope ? { input: JSON.stringify(args.env) } : {}),
      fds: [exeFd, cwdFd, ...(scope ? [scope.membership, "output" as const] : [])],
    }),
  ).pipe(Effect.ensuring(Effect.sync(() => scope && closeQuietly(scope.membership))));
}

/** The workload's output, status pipe and exit, as the dispatch outcome (S2.7: over the ProcService handle). */
function observeWorkload(child: ProcHandle, scope: ReturnType<typeof openDescendantScope>, out: { hash: crypto.Hash; bytes: number }, onStatus: (text: string) => void) {
  let status = "";
  const exit = child.exit.pipe(
    Effect.map((code): [number | null, NodeJS.Signals | null] => [code, null]),
    // eslint-disable-next-line no-restricted-syntax -- refusal-ok: a signal at exit is part of the outcome, not a failure
    Effect.catchTag("ProcBroken", (e) => Effect.succeed<[number | null, NodeJS.Signals | null]>([null, e.signal ?? null])),
  );
  const readStatus = Stream.runForEach(child.output(6), (b) => Effect.sync(() => { const text = Buffer.from(b).toString(); status += text; onStatus(text); }));
  return Effect.all([collect(child.stdout, out), collect(child.stderr, out), scope ? readStatus : Effect.void, exit], { concurrency: "unbounded" }).pipe(
    Effect.map(([, , , [exitCode, exitSignal]]): DispatchOutcome => {
      let code = exitCode;
      let signal = exitSignal;
      if (scope) {
        if (status.startsWith("JE")) return failed(`spawn failed: ${status.slice(2)}`);
        if (/^JC\d+$/.test(status)) { code = Number(status.slice(2)); signal = null; }
        else if (/^JSSIG[A-Z0-9]+$/.test(status)) { code = null; signal = status.slice(2) as NodeJS.Signals; }
        else return { state: "unknown", ambiguity: "lost-acknowledgement", evidenceDigest: null, detail: "workload status missing", result: {} };
      }
      const outputDigest = out.hash.digest("hex");
      const evidence = admissionDigest({ exitCode: code, signal, outputDigest, outputBytes: out.bytes });
      return { state: "confirmed", ambiguity: null, evidenceDigest: evidence, detail: `exited ${code ?? signal}`, result: { exitCode: code, signal, outputDigest, outputBytes: out.bytes } };
    }),
  );
}

/** "timeout" once `timeoutMs` pass, or "revoked" when `cancellation` aborts, whichever comes first. */
function cancelledBy(timeoutMs: number, cancellation?: AbortSignal) {
  // eslint-disable-next-line no-restricted-syntax -- refusal-ok: neither side can fail
  return Effect.race(
    Effect.as(Effect.sleep(timeoutMs), "timeout"),
    Effect.callback<string>((resume) => {
      const abort = (): void => resume(Effect.succeed("revoked"));
      if (cancellation?.aborted) return abort();
      cancellation?.addEventListener("abort", abort, { once: true });
      return Effect.sync(() => cancellation?.removeEventListener("abort", abort));
    }),
  );
}

/** Execute the held workload (fd 3) in the held directory (fd 4), preserving the bound argv and environment. */
export function checkProcessSpawn(request: SpawnRequest, args: BrokerArgs<"process.spawn">, timeoutMs: number, privateDir: string, cancellation?: AbortSignal): DispatchCheck {
  const res = request.resourceIdentity;
  const exe = holdExecutable(res, privateDir);
  if ("detail" in exe) return { ok: false, detail: exe.detail };
  const cwd = holdDirectory(res.cwd);
  if ("detail" in cwd) {
    closeQuietly(exe.fd);
    exe.remove();
    return { ok: false, detail: cwd.detail };
  }
  const release = Effect.sync((): void => {
    closeQuietly(exe.fd);
    closeQuietly(cwd.fd);
    exe.remove();
  });
  const run = Effect.suspend((): Effect.Effect<DispatchOutcome, never, ProcService> => {
    const out = { hash: crypto.createHash("sha256"), bytes: 0 };
    let scope: ReturnType<typeof openDescendantScope>;
    try { scope = openDescendantScope(privateDir); }
    catch (error) { return Effect.succeed(failed(`cannot record descendant scope: ${errCode(error)}`)); }
    let status = "";
    const finish = (outcome: DispatchOutcome): Effect.Effect<DispatchOutcome> => Effect.gen(function* () {
      const empty = scope ? yield* stopDescendantScope(scope.leaf) : false;
      if (empty && scope) {
        // A stale record for a removed leaf is harmless and will be cleared on restart.
        try { fs.unlinkSync(scope.marker); } catch { /* retry at restart */ }
      }
      if (scope || outcome.state === "unknown") {
        outcome.result.descendantCleanup = empty && status.startsWith("J") ? "confirmed-scope-empty" : "unknown";
        outcome.detail += `; local descendant cleanup: ${outcome.result.descendantCleanup}`;
        outcome.evidenceDigest = admissionDigest({ evidence: outcome.evidenceDigest, ...outcome.result });
      }
      return outcome;
    });
    const dispatch = Effect.scoped(
      Effect.gen(function* () {
        const child = yield* launchWorkload(args, exe.fd, cwd.fd, scope);
        // eslint-disable-next-line no-restricted-syntax -- refusal-ok: both sides end in an outcome; neither fails with a refusal
        return yield* Effect.raceFirst(
          observeWorkload(child, scope, out, (b) => { status += b; }),
          Effect.flatMap(cancelledBy(timeoutMs, cancellation), (reason) =>
            Effect.as(child.signal("SIGKILL"), { state: "unknown", ambiguity: reason === "timeout" ? "timeout" : "lost-acknowledgement", evidenceDigest: null, detail: reason, result: {} } as DispatchOutcome),
          ),
        );
      }),
      // eslint-disable-next-line no-restricted-syntax -- refusal-ok: a workload that could not start is a failed dispatch, as before
    ).pipe(Effect.catchTag("ProcBroken", (e) => Effect.succeed(failed(`spawn failed: ${e.code ?? e.message}`))));
    return Effect.flatMap(dispatch, finish);
  });
  return { ok: true, run, release };
}
