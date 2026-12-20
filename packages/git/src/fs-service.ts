// MSN-0415 (#400 S1.4): FsService on both layers. The sync constructor runs node:fs; the async one runs over effect's
// FileSystem, which platform.ts provides from platform-node-shared. Both keep today's write order: a temp file in the
// same directory (created exclusively), then rename; a failure removes the temp file and leaves the target as it was.
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import nodePath from "node:path";
import { Effect, FileSystem, Layer, type Scope, Semaphore } from "effect";
import type { PlatformError } from "effect/PlatformError";
import { type AppendHandle, type FileKind, FsFailed, type FsError, FsService, Locked, NotFound, TransientIo } from "./services.js";

const TRANSIENT_ERRNO = new Set(["EAGAIN", "EBUSY", "EMFILE", "ENFILE", "EINTR", "ETIMEDOUT"]);
const TRANSIENT_TAG = new Set(["Busy", "WouldBlock", "TimedOut"]);

const tempNameFor = (target: string): string => `${target}.${String(process.pid)}-${crypto.randomBytes(4).toString("hex")}.tmp`;
const ownerToken = (): string => `${JSON.stringify({ token: crypto.randomUUID(), pid: process.pid })}\n`;
const lockedMessage = (path: string): string => `${path} is held by another process, or one crashed holding it; delete it only if none is running`;
const bytesOf = (data: string | Uint8Array): Uint8Array => (typeof data === "string" ? new TextEncoder().encode(data) : data);

function fromErrno(path: string, e: unknown): FsError {
  const code = (e as NodeJS.ErrnoException).code ?? "";
  const message = e instanceof Error ? e.message : String(e);
  // ENOTDIR: a parent is a file, so the path cannot exist.
  if (code === "ENOENT" || code === "ENOTDIR") return new NotFound({ path, message });
  return TRANSIENT_ERRNO.has(code) ? new TransientIo({ path, message }) : new FsFailed({ path, message });
}

/** NotFound as null: the path holds nothing. */
const orAbsent = <A>(effect: Effect.Effect<A, FsError>): Effect.Effect<A | null, FsError> =>
  Effect.catchTag(effect, "NotFound", () => Effect.succeed(null));

const kindOf = (s: { isFile(): boolean; isDirectory(): boolean; isSymbolicLink(): boolean; isSocket(): boolean }): FileKind =>
  s.isSymbolicLink() ? "symlink" : s.isFile() ? "file" : s.isDirectory() ? "directory" : s.isSocket() ? "socket" : "other";

const PLATFORM_KIND: Partial<Record<FileSystem.File.Type, FileKind>> = { File: "file", Directory: "directory", SymbolicLink: "symlink", Socket: "socket" };

const attempt = <A>(path: string, f: () => A): Effect.Effect<A, FsError> => Effect.try({ try: f, catch: (e) => fromErrno(path, e) });

function writeSync(file: string, data: string | Uint8Array, mode: number | undefined, durable: boolean): void {
  const fd = fs.openSync(file, "wx", mode);
  try {
    fs.writeFileSync(fd, data);
    if (durable) fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * The append handle and directory fsync over node:fs on both layers: effect's FileSystem cannot open with O_NOFOLLOW
 * or fsync a directory, and these are small durable writes (the admission journal, MSN-0453).
 */
function openAppendNode(path: string, mode: number): Effect.Effect<AppendHandle, FsError, Scope.Scope> {
  const open = attempt(path, () => fs.openSync(path, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_APPEND | fs.constants.O_NOFOLLOW, mode));
  return Effect.map(
    Effect.acquireRelease(open, (fd) => Effect.sync(() => fs.closeSync(fd)).pipe(Effect.ignore)),
    (fd): AppendHandle => ({
      fd,
      size: attempt(path, () => fs.fstatSync(fd).size),
      write: (data, offset) => attempt(path, () => fs.writeSync(fd, data, offset, data.length - offset)),
      sync: attempt(path, () => fs.fsyncSync(fd)),
      truncate: (length) => attempt(path, () => fs.ftruncateSync(fd, length)),
    }),
  );
}

function syncDirectoryNode(path: string): Effect.Effect<void, FsError> {
  return attempt(path, () => {
    const fd = fs.openSync(path, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
    try {
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
  });
}

/** A move over node:fs on both layers: effect's FileSystem copy does not keep symbolic links verbatim (npm ci's node_modules, MSN-0456). */
function moveNode(from: string, to: string): Effect.Effect<void, FsError> {
  return attempt(from, () => {
    try {
      fs.renameSync(from, to);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EXDEV") throw e;
      fs.cpSync(from, to, { recursive: true, verbatimSymlinks: true });
      fs.rmSync(from, { recursive: true, force: true });
    }
  });
}

export function makeFsSync(): FsService["Service"] {
  return {
    readText: (path) => attempt(path, () => fs.readFileSync(path, "utf8")),
    readBytes: (path) => attempt(path, () => new Uint8Array(fs.readFileSync(path))),
    makeDirectory: (path, options = {}) => attempt(path, () => void fs.mkdirSync(path, { recursive: true, ...(options.mode !== undefined ? { mode: options.mode } : {}) })),
    readDirectory: (path) => attempt(path, () => fs.readdirSync(path).sort()),
    realPath: (path) => attempt(path, () => fs.realpathSync(path)),
    stat: (path, options = {}) => orAbsent(attempt(path, () => kindOf(options.follow === true ? fs.statSync(path) : fs.lstatSync(path)))),
    info: (path, options = {}) =>
      orAbsent(
        attempt(path, () => {
          const s = options.follow === true ? fs.statSync(path) : fs.lstatSync(path);
          return { kind: kindOf(s), uid: s.uid, size: s.size, mtimeMs: s.mtimeMs };
        }),
      ),
    readTail: (path, maxBytes) =>
      attempt(path, () => {
        const size = fs.statSync(path).size;
        if (size <= maxBytes) return new Uint8Array(fs.readFileSync(path));
        const fd = fs.openSync(path, "r");
        try {
          const buffer = Buffer.alloc(maxBytes);
          const read = fs.readSync(fd, buffer, 0, maxBytes, size - maxBytes);
          return new Uint8Array(buffer.buffer, buffer.byteOffset, read);
        } finally {
          fs.closeSync(fd);
        }
      }),
    openWriteScoped: (path) =>
      Effect.map(
        Effect.acquireRelease(attempt(path, () => fs.openSync(path, "w")), (fd) => Effect.sync(() => fs.closeSync(fd)).pipe(Effect.ignore)),
        (fd) => (data: Uint8Array) =>
          attempt(path, () => {
            for (let at = 0; at < data.length; ) at += fs.writeSync(fd, data, at);
          }),
      ),
    writeAtomic: (path, data, options = {}) =>
      attempt(path, () => {
        const tmp = tempNameFor(path);
        try {
          writeSync(tmp, data, options.mode, options.durable === true);
          fs.renameSync(tmp, path);
        } catch (err) {
          fs.rmSync(tmp, { force: true });
          throw err;
        }
      }),
    mkdtempScoped: (prefix, directory) =>
      Effect.acquireRelease(
        attempt(directory ?? os.tmpdir(), () => fs.mkdtempSync(nodePath.join(directory ?? os.tmpdir(), prefix))),
        (dir) =>
          Effect.sync(() => {
            try {
              fs.rmSync(dir, { recursive: true, force: true });
            } catch {
              // As the async layer: a directory that cannot be removed does not turn the run into a failure.
            }
          }),
      ),
    openAppendScoped: (path, options = {}) => openAppendNode(path, options.mode ?? 0o600),
    syncDirectory: syncDirectoryNode,
    remove: (path, options = {}) => attempt(path, () => fs.rmSync(path, { recursive: options.recursive === true, force: true })),
    move: moveNode,
    chmod: (path, mode) => attempt(path, () => fs.chmodSync(path, mode)),
    lockScoped: (path) => {
      const owner = ownerToken();
      const acquire = Effect.try({
        try: () => fs.writeFileSync(path, owner, { flag: "wx", mode: 0o600 }),
        catch: (e): Locked | FsError => ((e as NodeJS.ErrnoException).code === "EEXIST" ? new Locked({ path, message: lockedMessage(path) }) : fromErrno(path, e)),
      });
      const release = Effect.sync(() => {
        try {
          if (fs.readFileSync(path, "utf8") === owner) fs.rmSync(path);
        } catch {
          // Gone or unreadable: someone else's now, or nothing to release.
        }
      });
      return Effect.acquireRelease(acquire, () => release);
    },
  };
}

/**
 * platform-node-shared reports EMFILE, EAGAIN and the rest as reason "Unknown", so the errno of the cause decides first,
 * through the same table as the sync layer; the message keeps the errno text.
 */
export function fromPlatform(path: string, e: PlatformError): FsError {
  const cause = e.reason._tag === "BadArgument" ? undefined : (e.reason.cause as NodeJS.ErrnoException | undefined);
  if (cause instanceof Error && typeof cause.code === "string") return fromErrno(path, cause);
  const tag = e.reason._tag;
  if (tag === "NotFound") return new NotFound({ path, message: e.message });
  return TRANSIENT_TAG.has(tag) ? new TransientIo({ path, message: e.message }) : new FsFailed({ path, message: e.message });
}

/** The async layer's tail read: seek to the last `maxBytes` and read them. */
function readTailAsync(fsys: FileSystem.FileSystem, path: string, maxBytes: number): Effect.Effect<Uint8Array, FsError> {
  return Effect.scoped(
    Effect.gen(function* () {
      const file = yield* fsys.open(path, { flag: "r" });
      const size = Number((yield* file.stat).size);
      const want = Math.min(size, maxBytes);
      if (want === 0) return new Uint8Array();
      const read = yield* file.readAlloc(want, { position: BigInt(size - want) });
      return read._tag === "Some" ? new Uint8Array(read.value.buffer, read.value.byteOffset, read.value.byteLength) : new Uint8Array();
    }),
  ).pipe(Effect.mapError((e) => fromPlatform(path, e)));
}

/** The async layer's write sink: one write at a time, so concurrent writers never interleave inside a chunk. */
function openWriteAsync(fsys: FileSystem.FileSystem, path: string): Effect.Effect<(data: Uint8Array) => Effect.Effect<void, FsError>, FsError, Scope.Scope> {
  return Effect.gen(function* () {
    const file = yield* fsys.open(path, { flag: "w" }).pipe(Effect.mapError((e) => fromPlatform(path, e)));
    const lock = yield* Semaphore.make(1);
    return (data: Uint8Array) => lock.withPermits(1)(file.writeAll(data).pipe(Effect.mapError((e) => fromPlatform(path, e))));
  });
}

export const FsAsyncLive = Layer.effect(
  FsService,
  Effect.gen(function* () {
    const fsys = yield* FileSystem.FileSystem;
    const write = (tmp: string, data: Uint8Array, mode: number | undefined, durable: boolean) =>
      Effect.scoped(
        Effect.gen(function* () {
          const file = yield* fsys.open(tmp, { flag: "wx", ...(mode !== undefined ? { mode } : {}) });
          yield* file.writeAll(data);
          if (durable) yield* file.sync;
        }),
      );
    return FsService.of({
      readText: (path) => fsys.readFileString(path).pipe(Effect.mapError((e) => fromPlatform(path, e))),
      readBytes: (path) =>
        fsys.readFile(path).pipe(
          // A plain Uint8Array over the same bytes, as the sync layer returns (node's reader gives a Buffer).
          Effect.map((b) => new Uint8Array(b.buffer, b.byteOffset, b.byteLength)),
          Effect.mapError((e) => fromPlatform(path, e)),
        ),
      makeDirectory: (path, options = {}) =>
        fsys.makeDirectory(path, { recursive: true, ...(options.mode !== undefined ? { mode: options.mode } : {}) }).pipe(Effect.mapError((e) => fromPlatform(path, e))),
      realPath: (path) => fsys.realPath(path).pipe(Effect.mapError((e) => fromPlatform(path, e))),
      readTail: (path, maxBytes) => readTailAsync(fsys, path, maxBytes),
      openWriteScoped: (path) => openWriteAsync(fsys, path),
      stat: (path, options = {}) =>
        orAbsent(
          (options.follow === true ? fsys.stat(path) : fsys.lstat(path)).pipe(
            Effect.map((info): FileKind => PLATFORM_KIND[info.type] ?? "other"),
            Effect.mapError((e) => fromPlatform(path, e)),
          ),
        ),
      info: (path, options = {}) =>
        orAbsent(
          (options.follow === true ? fsys.stat(path) : fsys.lstat(path)).pipe(
            Effect.map((i) => ({ kind: PLATFORM_KIND[i.type] ?? "other", uid: i.uid._tag === "Some" ? i.uid.value : -1, size: Number(i.size), mtimeMs: i.mtime._tag === "Some" ? i.mtime.value.getTime() : 0 })),
            Effect.mapError((e) => fromPlatform(path, e)),
          ),
        ),
      readDirectory: (path) =>
        fsys.readDirectory(path).pipe(
          Effect.map((names) => [...names].sort()),
          Effect.mapError((e) => fromPlatform(path, e)),
        ),
      writeAtomic: (path, data, options = {}) => {
        const tmp = tempNameFor(path);
        return write(tmp, bytesOf(data), options.mode, options.durable === true).pipe(
          Effect.andThen(fsys.rename(tmp, path)),
          Effect.mapError((e) => fromPlatform(path, e)),
          // On failure and on interruption alike, the temp file goes and the target stays as it was.
          Effect.onExit((exit) => (exit._tag === "Success" ? Effect.void : fsys.remove(tmp, { force: true }).pipe(Effect.ignore))),
        );
      },
      mkdtempScoped: (prefix, directory) =>
        Effect.acquireRelease(
          fsys.makeTempDirectory({ prefix, directory: directory ?? os.tmpdir() }).pipe(Effect.mapError((e) => fromPlatform(directory ?? os.tmpdir(), e))),
          (dir) => fsys.remove(dir, { recursive: true, force: true }).pipe(Effect.ignore),
        ),
      openAppendScoped: (path, options = {}) => openAppendNode(path, options.mode ?? 0o600),
      syncDirectory: syncDirectoryNode,
      remove: (path, options = {}) => fsys.remove(path, { recursive: options.recursive === true, force: true }).pipe(Effect.mapError((e) => fromPlatform(path, e))),
      move: moveNode,
      chmod: (path, mode) => fsys.chmod(path, mode).pipe(Effect.mapError((e) => fromPlatform(path, e))),
      lockScoped: (path) => {
        const owner = ownerToken();
        const acquire = fsys
          .writeFileString(path, owner, { flag: "wx", mode: 0o600 })
          .pipe(Effect.mapError((e): Locked | FsError => (e.reason._tag === "AlreadyExists" ? new Locked({ path, message: lockedMessage(path) }) : fromPlatform(path, e))));
        const release = fsys.readFileString(path).pipe(
          Effect.flatMap((held) => (held === owner ? fsys.remove(path) : Effect.void)),
          Effect.ignore,
        );
        return Effect.acquireRelease(acquire, () => release);
      },
    });
  }),
);

export const FsSyncLive = Layer.succeed(FsService, makeFsSync());
