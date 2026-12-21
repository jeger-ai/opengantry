import { Effect, type Scope } from "effect";
import fs from "node:fs";
import path from "node:path";
import { errorMessage } from "#core/user-error.js";
import { FsFailed } from "#git/services.js";
import { CAGE_HOST_STATE_ENV } from "./cage-host-git.js";

/** Open `dir` one component at a time, each by its parent's descriptor, and return the last descriptor. */
function openPinnedDirectory(dir: string, create: boolean): number {
  if (process.platform !== "linux" || !path.isAbsolute(dir) || path.normalize(dir) !== dir) {
    throw new Error("cage: expected an absolute Linux directory path");
  }
  const flags = fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW | fs.constants.O_RDONLY;
  let fd = fs.openSync("/", flags);
  try {
    for (const part of dir.split("/").filter(Boolean)) {
      const child = `/proc/self/fd/${String(fd)}/${part}`;
      if (create) {
        try {
          fs.mkdirSync(child);
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
        }
      }
      const next = fs.openSync(child, flags);
      fs.closeSync(fd);
      fd = next;
    }
    return fd;
  } catch (err) {
    fs.closeSync(fd);
    throw err;
  }
}

const isLeafPath = (abs: string): boolean => path.isAbsolute(abs) && path.normalize(abs) === abs && ![".", ".."].includes(path.basename(abs));

/**
 * On a trusted host, `dir` anchored one directory at a time, so a live rename cannot redirect an operation: the pinned
 * path, its descriptor held until the scope closes (MSN-0469). A failure to pin is FsFailed with the error's message (its
 * errno first). Owner decision (MSN-0473, S4.5): the descriptor walk stays on node:fs, as cage-scope-raw does; FsService
 * has no descriptor-relative open.
 */
export function pinnedCageDirectory(dir: string, create: boolean): Effect.Effect<string, FsFailed, Scope.Scope> {
  if (process.env[CAGE_HOST_STATE_ENV] === undefined) return Effect.succeed(dir);
  const pin = Effect.try({ try: () => openPinnedDirectory(dir, create), catch: (e) => new FsFailed({ path: dir, message: errorMessage(e) }) });
  return Effect.map(Effect.acquireRelease(pin, (fd) => Effect.sync(() => fs.closeSync(fd))), (fd) => `/proc/self/fd/${String(fd)}`);
}

/** The leaf's path under its pinned parent, for the scope (MSN-0469). */
export function pinnedCageParent(abs: string, create: boolean): Effect.Effect<string, FsFailed, Scope.Scope> {
  if (process.env[CAGE_HOST_STATE_ENV] === undefined) return Effect.succeed(abs);
  if (!isLeafPath(abs)) {
    return Effect.fail(new FsFailed({ path: abs, message: "cage: expected a normalized absolute path" }));
  }
  return Effect.map(pinnedCageDirectory(path.dirname(abs), create), (dir) => path.join(dir, path.basename(abs)));
}

/** Whether pinned reads open a leaf without following it (a trusted host), as {@link withCageReadFile} does. */
export const cageReadsNoFollow = (): boolean => process.env[CAGE_HOST_STATE_ENV] !== undefined;

/**
 * Open a leaf (under its pinned parent on a trusted host, without following it), and check its type before reading
 * through the descriptor. The synchronous form, for the config read (MSN-0473).
 */
export function withCageReadFile<T>(abs: string, read: (fd: number, stat: fs.Stats) => T): T {
  const host = process.env[CAGE_HOST_STATE_ENV] !== undefined;
  if (host && !isLeafPath(abs)) throw new Error("cage: expected a normalized absolute path");
  const dir = host ? openPinnedDirectory(path.dirname(abs), false) : null;
  try {
    const pinned = dir === null ? abs : `/proc/self/fd/${String(dir)}/${path.basename(abs)}`;
    const fd = fs.openSync(pinned, host ? fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK : fs.constants.O_RDONLY);
    try {
      const stat = fs.fstatSync(fd);
      if (!stat.isFile()) throw new Error("cage: expected a regular file");
      return read(fd, stat);
    } finally {
      fs.closeSync(fd);
    }
  } finally {
    if (dir !== null) fs.closeSync(dir);
  }
}
