// MSN-0415 (#400 S1.4, ADR-0064 §4a): the service tags ported code depends on for git, files and child processes.
// Two live layers implement them (packages/git/src/platform.ts): PlatformSyncLive while sync callers remain,
// PlatformLive on platform-node-shared. Test layers live in packages/git/src/testing/. The errors are service
// failures, not refusals: the porting slice maps them to its GXT_* refusal (S2.1, S2.2).
import type { Duplex } from "node:stream";
import { Context, Data, type Effect, type Scope, type Stream } from "effect";

/** A child process that did not run to an exit code: spawn failed, output overflowed maxBuffer, or a signal killed it. */
export class ProcBroken extends Data.TaggedError("ProcBroken")<{
  readonly command: string;
  readonly message: string;
  readonly stderr: string;
  /** The signal that killed the child (spawnScoped). */
  readonly signal?: NodeJS.Signals;
  /** The errno code when the spawn itself failed (spawnScoped), such as ENOENT. */
  readonly code?: string;
}> {}
/** A streaming or long-lived child asked of PlatformSyncLive; raised as a defect (use runBridgePromise and PlatformLive). */
export class SyncUnsupported extends Data.TaggedError("SyncUnsupported")<{ readonly operation: string }> {}
/** git did not run to an exit code (the `broken` run of gitRunBytes, MSN-0389). */
export class GitBroken extends Data.TaggedError("GitBroken")<{ readonly args: ReadonlyArray<string>; readonly message: string }> {}
/** A git read that must succeed did not; `code` is the refusal code gitOutput was given (exit 2), if any. */
export class GitFailed extends Data.TaggedError("GitFailed")<{
  readonly args: ReadonlyArray<string>;
  readonly message: string;
  readonly code?: string;
}> {}
/** `cwd` is not inside a git work tree. */
export class NotARepository extends Data.TaggedError("NotARepository")<{ readonly cwd: string; readonly message: string }> {}
/** The path does not exist (never retried). */
export class NotFound extends Data.TaggedError("NotFound")<{ readonly path: string; readonly message: string }> {}
/** A failure worth retrying at today's retry sites (busy, would block, too many open files, timed out). */
export class TransientIo extends Data.TaggedError("TransientIo")<{ readonly path: string; readonly message: string }> {}
/** Any other file-system failure. */
export class FsFailed extends Data.TaggedError("FsFailed")<{ readonly path: string; readonly message: string }> {}
/** Another holder has the lock file. */
export class Locked extends Data.TaggedError("Locked")<{ readonly path: string; readonly message: string }> {}

export interface ProcOptions {
  readonly cwd?: string;
  /** The child's whole environment; omitted, it inherits this process's. */
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly input?: string;
  /** Bytes per output stream before the run counts as broken (default 32 MiB, as git's). */
  readonly maxBuffer?: number;
  /** run: milliseconds before the child is killed and the run is broken with code ETIMEDOUT (default none). */
  readonly timeout?: number;
  /**
   * spawnScoped: the child leads its own process group, which closing the scope kills as a whole (default true).
   * "on-interrupt" (also for run): the group is killed only when the run is interrupted, so what a finished child left
   * running stays; it leads a group only where {@link EndsByInterrupt} is set, else it stays in this process's group.
   */
  readonly group?: boolean | "on-interrupt";
  /** spawnScoped: stdin, stdout and stderr (default pipe; stdin ignore without input). */
  readonly stdio?: readonly [ProcStdio, ProcStdio, ProcStdio];
  /**
   * spawnScoped: the child's fds from 3 on, each a held fd of this process, "output" (a pipe read through output(n)) or
   * "ignore" (left closed, so a later fd sits past a gap; MSN-0472, the probe's inherited-fd canary).
   */
  readonly fds?: ReadonlyArray<number | "output" | "ignore">;
  /** spawnScoped: the child's argv[0] (default the command). */
  readonly argv0?: string;
}

export type ProcStdio = "pipe" | "inherit" | "ignore";

export interface ProcResult {
  readonly status: number;
  readonly stdout: Uint8Array;
  readonly stderr: Uint8Array;
}

export type ProcChunk =
  | { readonly _tag: "Stdout" | "Stderr"; readonly bytes: Uint8Array }
  | { readonly _tag: "Exit"; readonly status: number };

export interface ProcHandle {
  readonly pid: number;
  readonly stdout: Stream.Stream<Uint8Array, ProcBroken>;
  readonly stderr: Stream.Stream<Uint8Array, ProcBroken>;
  /** The exit code; a child killed by a signal fails with ProcBroken. */
  readonly exit: Effect.Effect<number, ProcBroken>;
  readonly kill: (signal?: NodeJS.Signals) => Effect.Effect<void, ProcBroken>;
  /** Send `signal` to the child (its group when it leads one), without escalating to SIGKILL. */
  readonly signal: (signal: NodeJS.Signals) => Effect.Effect<void, ProcBroken>;
  /** What the child writes to fd `fd`, an "output" entry of ProcOptions.fds. */
  readonly output: (fd: number) => Stream.Stream<Uint8Array, ProcBroken>;
}

/**
 * This process ends by interrupting its Effects, so a signal reaches their children through the interrupt (MSN-0487). The
 * bins set it. In a program that dies by the signal instead, a child in a group of its own would outlive Ctrl-C.
 */
export const EndsByInterrupt = Context.Reference<boolean>("@jeger-ai/opengantry/EndsByInterrupt", { defaultValue: () => false });

/** Every child process. `stream` and `spawnScoped` exist on PlatformLive only; PlatformSyncLive dies with SyncUnsupported. */
export class ProcService extends Context.Service<
  ProcService,
  {
    readonly run: (command: string, args: ReadonlyArray<string>, options?: ProcOptions) => Effect.Effect<ProcResult, ProcBroken>;
    /** stdout and stderr chunks as they come, then one Exit chunk. */
    readonly stream: (command: string, args: ReadonlyArray<string>, options?: ProcOptions) => Stream.Stream<ProcChunk, ProcBroken>;
    /** A running child; closing the scope kills it if it is still running. */
    readonly spawnScoped: (command: string, args: ReadonlyArray<string>, options?: ProcOptions) => Effect.Effect<ProcHandle, ProcBroken, Scope.Scope>;
  }
>()("@jeger-ai/opengantry/ProcService") {}

export interface GitRunOptions {
  readonly maxBuffer?: number;
  readonly input?: string;
  /** Extra variables over gitChildEnv(); the repository-location variables are still removed. */
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** `GIT_INDEX_FILE` for this run only. */
  readonly indexFile?: string;
}

/** A git run that reached an exit code; `ok` is exit 0. */
export interface GitRunResult<Out> {
  readonly ok: boolean;
  readonly status: number;
  readonly stdout: Out;
  readonly stderr: string;
}

/** git, always as `git -C <root>` with gitChildEnv() (MSN-0266), over ProcService. */
export class GitService extends Context.Service<
  GitService,
  {
    readonly runBytes: (root: string, args: ReadonlyArray<string>, options?: GitRunOptions) => Effect.Effect<GitRunResult<Uint8Array>, GitBroken>;
    readonly run: (root: string, args: ReadonlyArray<string>, options?: GitRunOptions) => Effect.Effect<GitRunResult<string>, GitBroken>;
    /** stdout of a read that must succeed; a non-zero exit is GitFailed, never an empty listing (MSN-0389). */
    readonly output: (root: string, args: ReadonlyArray<string>, options?: { readonly maxBuffer?: number; readonly code?: string }) => Effect.Effect<string, GitBroken | GitFailed>;
    /** A file at a commit; null only when git lists nothing at that path. */
    readonly blobAt: (root: string, rev: string, rel: string, maxBuffer?: number) => Effect.Effect<string | null, GitBroken | GitFailed>;
    readonly repoRoot: (cwd: string) => Effect.Effect<string, NotARepository>;
  }
>()("@jeger-ai/opengantry/GitService") {}

export type FsError = NotFound | TransientIo | FsFailed;

export type FileKind = "file" | "directory" | "symlink" | "socket" | "other";

/** What is at a path: its kind, owner and size. */
export interface FileInfo {
  readonly kind: FileKind;
  /** The owner's uid; -1 where the platform reports none. */
  readonly uid: number;
  readonly size: number;
  /** Last modification, in milliseconds since the epoch (0 where the platform reports none; MSN-0463). */
  readonly mtimeMs: number;
  /** The permission bits (`st_mode & 0o7777`; MSN-0469). */
  readonly mode: number;
}

/** A directory entry and what it is, without following it (MSN-0469). */
export interface DirectoryEntry {
  readonly name: string;
  readonly kind: FileKind;
}

/**
 * A regular file held open by one descriptor (MSN-0469, the cage snapshot): its size and permission bits come from that
 * descriptor's fstat, and its bytes or digest are read through it, so a swap after the open is never read.
 */
export interface RegularFile {
  readonly size: number;
  readonly mode: number;
  readonly read: Effect.Effect<Uint8Array, FsError>;
  /** The sha256 of the content, streamed in 1 MiB chunks (files over the in-memory cap are hashed, never held). */
  readonly sha256: Effect.Effect<string, FsError>;
}

/**
 * A file opened to append (O_WRONLY | O_CREAT | O_APPEND | O_NOFOLLOW): the admission journal and its input summary.
 * `fd` is the descriptor (a test seam may write through it; -1 on the test layer).
 */
export interface AppendHandle {
  readonly fd: number;
  /** The file's size now (fstat). */
  readonly size: Effect.Effect<number, FsError>;
  /** Write from `offset` to the end of `data`; returns the bytes written, which may be fewer (a short write). */
  readonly write: (data: Uint8Array, offset: number) => Effect.Effect<number, FsError>;
  readonly sync: Effect.Effect<void, FsError>;
  readonly truncate: (length: number) => Effect.Effect<void, FsError>;
}

export class FsService extends Context.Service<
  FsService,
  {
    readonly readText: (path: string) => Effect.Effect<string, FsError>;
    /** The file's bytes as stored (a digest hashes bytes, never decoded text). */
    readonly readBytes: (path: string) => Effect.Effect<Uint8Array, FsError>;
    /** The directory and any missing parents; one that exists already is fine. */
    readonly makeDirectory: (path: string, options?: { readonly mode?: number }) => Effect.Effect<void, FsError>;
    /** The path with every symbolic link resolved (realpath); a missing path is NotFound. */
    readonly realPath: (path: string) => Effect.Effect<string, FsError>;
    /** What is at the path (`follow`: through a final symbolic link, as stat; else lstat); null when nothing is. */
    readonly stat: (path: string, options?: { readonly follow?: boolean }) => Effect.Effect<FileKind | null, FsError>;
    /** {@link stat} with the owner and size; null when nothing is there. */
    readonly info: (path: string, options?: { readonly follow?: boolean }) => Effect.Effect<FileInfo | null, FsError>;
    /** The last `maxBytes` bytes of a file, or all of it when it is smaller (a gate log is read tail-capped). */
    readonly readTail: (path: string, maxBytes: number) => Effect.Effect<Uint8Array, FsError>;
    /** A new (truncated) file written chunk by chunk, in order; closed when the scope closes. */
    readonly openWriteScoped: (path: string) => Effect.Effect<(data: Uint8Array) => Effect.Effect<void, FsError>, FsError, Scope.Scope>;
    /** The names in a directory, sorted. */
    readonly readDirectory: (path: string) => Effect.Effect<ReadonlyArray<string>, FsError>;
    /** The entries of a directory with their kinds, in the order the file system lists them (MSN-0469). */
    readonly readDirectoryEntries: (path: string) => Effect.Effect<ReadonlyArray<DirectoryEntry>, FsError>;
    /** The target a symbolic link holds, verbatim (MSN-0469). */
    readonly readLink: (path: string) => Effect.Effect<string, FsError>;
    /** A new symbolic link at `path` holding `target` (MSN-0469). */
    readonly makeSymlink: (target: string, path: string) => Effect.Effect<void, FsError>;
    /**
     * The regular file at `path` held open for the scope (`noFollow`: O_NOFOLLOW | O_NONBLOCK, as the cage's pinned reads
     * open a leaf); anything but a regular file fails with FsFailed (MSN-0469).
     */
    readonly openRegularScoped: (path: string, options?: { readonly noFollow?: boolean }) => Effect.Effect<RegularFile, FsError, Scope.Scope>;
    /**
     * Temp file in the same directory, then rename; `durable` fsyncs before the rename; `exactMode` sets `mode` on the temp
     * file past the umask before the rename (the cage's restore, MSN-0469).
     */
    readonly writeAtomic: (
      path: string,
      data: string | Uint8Array,
      options?: { readonly mode?: number; readonly durable?: boolean; readonly exactMode?: boolean },
    ) => Effect.Effect<void, FsError>;
    /** A new directory under `directory` (default: the OS temp dir), removed with its contents when the scope closes. */
    readonly mkdtempScoped: (prefix: string, directory?: string) => Effect.Effect<string, FsError, Scope.Scope>;
    /**
     * A lock file created exclusively (0600) with a unique owner token. Held by another: Locked, no takeover. Released
     * when the scope closes, and only while it still holds this owner's token.
     */
    readonly lockScoped: (path: string) => Effect.Effect<void, Locked | FsError, Scope.Scope>;
    /** Open to append (never through a final symlink); closed when the scope closes. */
    readonly openAppendScoped: (path: string, options?: { readonly mode?: number }) => Effect.Effect<AppendHandle, FsError, Scope.Scope>;
    /** fsync a directory, so a new entry in it survives a crash. */
    readonly syncDirectory: (path: string) => Effect.Effect<void, FsError>;
    /** Remove what is at the path (`recursive`: a directory with its contents); nothing there is fine. */
    readonly remove: (path: string, options?: { readonly recursive?: boolean }) => Effect.Effect<void, FsError>;
    /** Rename `from` to `to`; across file systems (EXDEV), a copy that keeps symbolic links verbatim, then `from` is removed. */
    readonly move: (from: string, to: string) => Effect.Effect<void, FsError>;
    /** Set the permission bits (the credential store tightens what an earlier run created, MSN-0457). */
    readonly chmod: (path: string, mode: number) => Effect.Effect<void, FsError>;
  }
>()("@jeger-ai/opengantry/FsService") {}

/** A broker socket that could not be listened on or connected to: node's error code and message. */
export class SocketFailed extends Data.TaggedError("SocketFailed")<{ readonly path: string; readonly code: string | undefined; readonly message: string }> {}

/**
 * The admission broker's local Unix socket (S2.6, D1): the only network code, raw node:net in platform.ts. Connections
 * are plain Duplex streams. Not part of the Platform layers: only the broker and its client provide BrokerSocketLive.
 */
export class BrokerSocket extends Context.Service<
  BrokerSocket,
  {
    /**
     * Listen at `path` (created under umask 0177, then mode 0600); `onConnection` gets each connection. When the scope
     * closes: stop accepting, wait for open connections to close, remove the socket file.
     */
    readonly listen: (path: string, onConnection: (connection: Duplex) => void) => Effect.Effect<void, SocketFailed, Scope.Scope>;
    /** A connection to the socket at `path`, destroyed when the scope closes. */
    readonly connect: (path: string) => Effect.Effect<Duplex, SocketFailed, Scope.Scope>;
  }
>()("@jeger-ai/opengantry/BrokerSocket") {}

/** Every service a ported module may need from the platform. */
export type Platform = GitService | FsService | ProcService;
