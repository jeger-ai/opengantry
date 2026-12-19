/**
 * What `git.publish` reads from the candidate's repository (issue #356, PR #376 review): its object files, copied, and
 * one remote's URLs, parsed here. Git never runs inside the candidate's repository, so nothing there (config, includes,
 * `commondir`, `objects/info/alternates`, hooks) steers a git the broker starts.
 *
 * - The common dir is pinned from the broker's own git dir (`--absolute-git-dir` at start, physical): the git dir
 *   itself, or, when it holds a `commondir` file, the linked-worktree parent its location implies
 *   (`<common>/worktrees/<name>`). A `commondir` that names anything else is refused.
 * - Objects are copied, never borrowed through alternates (git follows alternates recursively, so a candidate that
 *   writes `objects/info/alternates` could otherwise make the broker push history the sandbox cannot read). Only loose
 *   objects (`objects/xx/<hex>`) and `objects/pack/pack-<hex>.{pack,idx}` are copied; `objects/info/*` (alternates,
 *   http-alternates, commit-graph) is skipped. Every directory is held open (`O_DIRECTORY | O_NOFOLLOW`) and every file
 *   is opened inside the held directory (`/proc/self/fd/<dir>/<name>`, the `openat` equivalent) with `O_NOFOLLOW`; a
 *   symlink or a non-regular file is skipped, and a file with more than one link refuses the publish (its other name
 *   may be a file the sandbox cannot read). The caller then proves the commit's closure is complete in the copy.
 * - The remote's URLs come from `<common>/config` by a minimal parser: no `include`/`includeIf`, no `insteadOf`.
 *
 * MSN-0454 (#400 S3.4b): the exported reads are Effects. Their fd-held reads stay node:fs on purpose (owner decision:
 * the directory pinning through `/proc/self/fd` and the fd-relative opens are the TOCTOU defence), each run inside the
 * Effect; CandidateRepoError became the GXT_ADMISSION_CANDIDATE_REPO refusal, its messages unchanged (A3.8).
 */
import fs from "node:fs";
import path from "node:path";
import { Effect } from "effect";
import { GXT_ERROR } from "#core/error-codes.js";
import { EXIT_CODE } from "#core/exit-codes.js";
import { type RefusalOf, refusal } from "#core/refusal.js";

const C = fs.constants;
const fdPath = (fd: number, name?: string): string => (name === undefined ? `/proc/self/fd/${fd}` : `/proc/self/fd/${fd}/${name}`);
const errCode = (err: unknown): string => (err as NodeJS.ErrnoException).code ?? String(err);

/** The most object bytes one publish copies; a larger store is refused rather than filling the broker's disk. */
const MAX_OBJECT_COPY_BYTES = 8 * 1024 ** 3;
const MAX_CONFIG_BYTES = 1024 * 1024;
const COPY_CHUNK = 1024 * 1024;

/** The candidate repository cannot be read safely: what the broker refuses a publish with. */
export type CandidateRepoRefusal = RefusalOf<typeof GXT_ERROR.ADMISSION_CANDIDATE_REPO>;

const candidateRepo = (message: string): CandidateRepoRefusal => refusal(GXT_ERROR.ADMISSION_CANDIDATE_REPO, message, { exitCode: EXIT_CODE.FAILURE });

/** Whether `e` is the candidate-repository refusal. */
export const isCandidateRepoRefusal = (e: unknown): e is CandidateRepoRefusal => (e as { gxtCode?: string } | null)?.gxtCode === GXT_ERROR.ADMISSION_CANDIDATE_REPO;

/** A hardened read run inside the Effect: its refusal fails it, anything else stays the defect it was. */
function hardened<A>(f: () => A): Effect.Effect<A, CandidateRepoRefusal> {
  return Effect.suspend(() => {
    try {
      return Effect.succeed(f());
    } catch (e) {
      return isCandidateRepoRefusal(e) ? Effect.fail(e) : Effect.die(e);
    }
  });
}

function closeQuietly(fd: number | null): void {
  if (fd === null) return;
  try {
    fs.closeSync(fd);
  } catch {
    /* already closed */
  }
}

/** Hold a directory by its physical path: no symlink at the last component, none above it (the held path must match). */
function holdDir(physical: string): number {
  let fd: number | null = null;
  try {
    fd = fs.openSync(physical, C.O_RDONLY | C.O_DIRECTORY | C.O_NOFOLLOW);
    const held = fs.readlinkSync(fdPath(fd));
    if (held !== physical) throw candidateRepo(`${physical} resolves to ${held}`);
    return fd;
  } catch (err) {
    closeQuietly(fd);
    if (isCandidateRepoRefusal(err)) throw err;
    throw candidateRepo(`${physical}: ${errCode(err) === "ELOOP" ? "a symlink" : errCode(err)}`);
  }
}

/** A subdirectory of a held directory, not followed if it is a symlink; null if absent or not a real directory. */
function holdSubdir(dirFd: number, name: string): number | null {
  try {
    return fs.openSync(fdPath(dirFd, name), C.O_RDONLY | C.O_DIRECTORY | C.O_NOFOLLOW);
  } catch (err) {
    if (["ENOENT", "ELOOP", "ENOTDIR"].includes(errCode(err))) return null;
    throw err;
  }
}

/** A regular file inside a held directory, never through a symlink; null if absent. */
function readSmallFileAt(dirFd: number, name: string, max: number, where: string): string | null {
  let fd: number;
  try {
    fd = fs.openSync(fdPath(dirFd, name), C.O_RDONLY | C.O_NOFOLLOW | C.O_NONBLOCK);
  } catch (err) {
    if (errCode(err) === "ENOENT") return null;
    throw candidateRepo(`${where}/${name}: ${errCode(err) === "ELOOP" ? "a symlink" : errCode(err)}`);
  }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) throw candidateRepo(`${where}/${name} is not a regular file`);
    if (st.size > max) throw candidateRepo(`${where}/${name} is larger than ${max} bytes`);
    return fs.readFileSync(fd, "utf8");
  } finally {
    closeQuietly(fd);
  }
}

const realOrNull = (p: string): string | null => {
  try {
    return fs.realpathSync(p);
  } catch {
    return null;
  }
};

/** A small regular file read without following a symlink at its last component. */
function readNoFollow(file: string, max: number): string {
  let fd: number | null = null;
  try {
    fd = fs.openSync(file, C.O_RDONLY | C.O_NOFOLLOW | C.O_NONBLOCK);
    const st = fs.fstatSync(fd);
    if (!st.isFile()) throw candidateRepo(`${file} is not a regular file`);
    if (st.size > max) throw candidateRepo(`${file} is larger than ${max} bytes`);
    return fs.readFileSync(fd, "utf8");
  } catch (err) {
    if (isCandidateRepoRefusal(err)) throw err;
    throw candidateRepo(`${file}: ${errCode(err) === "ELOOP" ? "a symlink" : errCode(err)}`);
  } finally {
    closeQuietly(fd);
  }
}

/**
 * The git dir of the work tree at `root` (physical), resolved without running git and checked to belong to `root`
 * (PR #376 review round 2). In a linked worktree `<root>/.git` is a file the candidate can rewrite; running git there
 * would follow whatever it names, and a broker started afterwards would pin, read and copy another repository.
 *
 * - `<root>/.git` a real directory (not a symlink): that directory.
 * - `<root>/.git` a regular file: its one `gitdir:` line must name `<common>/worktrees/<name>`, whose `gitdir`
 *   back-pointer (read without following a symlink) names exactly `<root>/.git` and whose `commondir` resolves to
 *   `<common>`. Anything else (a submodule's `modules/` dir, another repository, another repository's worktree entry)
 *   refuses.
 */
function brokerGitDirSync(root: string): string {
  const dotGit = path.join(root, ".git");
  let st: fs.Stats;
  try {
    st = fs.lstatSync(dotGit);
  } catch (err) {
    throw candidateRepo(`${dotGit}: ${errCode(err)}; not a git work tree`);
  }
  if (st.isDirectory()) return dotGit;
  if (!st.isFile()) throw candidateRepo(`${dotGit} is neither a directory nor a regular file (a symlink?); refusing to guess the git dir`);
  const lines = readNoFollow(dotGit, 4096).split(/\r?\n/).filter((l) => l.trim() !== "");
  const m = lines.length === 1 ? /^gitdir: (.+)$/.exec(lines[0]!) : null;
  if (m === null) throw candidateRepo(`${dotGit} does not hold exactly one gitdir: line`);
  const target = realOrNull(path.resolve(root, m[1]!.trim()));
  if (target === null) throw candidateRepo(`${dotGit} names ${m[1]!.trim()}, which does not exist`);
  const common = path.dirname(path.dirname(target));
  if (path.basename(path.dirname(target)) !== "worktrees" || !fs.lstatSync(target).isDirectory()) {
    throw candidateRepo(`${dotGit} names ${target}, which is not a linked worktree entry (<common>/worktrees/<name>); refusing`);
  }
  const back = readNoFollow(path.join(target, "gitdir"), 4096).split("\n")[0]!.trim();
  const backReal = realOrNull(path.resolve(target, back));
  if (backReal !== dotGit) throw candidateRepo(`${target}/gitdir points at ${backReal ?? back}, not ${dotGit}: that worktree entry belongs to another work tree; refusing`);
  const named = readNoFollow(path.join(target, "commondir"), 4096).split("\n")[0]!.trim();
  if (realOrNull(path.resolve(target, named)) !== common) throw candidateRepo(`${target}/commondir does not name ${common}; refusing`);
  return target;
}

/**
 * The common dir of the broker's git dir. `gitDir` is the physical path the broker resolved at start; the result is
 * `gitDir` itself, or its linked-worktree parent when a `commondir` file names exactly that.
 */
function pinnedCommonDirSync(gitDir: string): string {
  const fd = holdDir(gitDir);
  try {
    const content = readSmallFileAt(fd, "commondir", 4096, gitDir);
    if (content === null) return gitDir;
    const named = content.split("\n")[0]!.trim();
    const expected = path.basename(path.dirname(gitDir)) === "worktrees" ? path.dirname(path.dirname(gitDir)) : null;
    let physical: string;
    try {
      physical = fs.realpathSync(path.resolve(gitDir, named));
    } catch {
      throw candidateRepo(`${gitDir}/commondir names ${named}, which does not exist`);
    }
    if (physical !== expected) throw candidateRepo(`${gitDir}/commondir points at ${physical}, not ${expected ?? "nothing (this git dir is not a linked worktree)"}; refusing to read objects from another repository`);
    return expected;
  } finally {
    closeQuietly(fd);
  }
}

/** Copy one regular file from a held directory; false (skipped) for a symlink, a non-regular file or a vanished one. */
function copyFileAt(dirFd: number, name: string, dest: string, budget: { left: number }): boolean {
  let src: number | null = null;
  let out: number | null = null;
  try {
    try {
      src = fs.openSync(fdPath(dirFd, name), C.O_RDONLY | C.O_NOFOLLOW | C.O_NONBLOCK);
    } catch (err) {
      if (["ENOENT", "ELOOP"].includes(errCode(err))) return false;
      throw err;
    }
    const st = fs.fstatSync(src);
    if (!st.isFile()) return false;
    // A second name for the file may be one the sandbox cannot read (an owner can hardlink their own unreadable file,
    // even under protected_hardlinks=1); the copy would then export it. `git clone --local` hardlinks objects too.
    if (st.nlink > 1) throw candidateRepo(`${name} has ${st.nlink} links (a hardlink, as \`git clone --local\` makes); run \`git repack -a -d\` in the repository so its objects have one link each, then retry`);
    if (st.size > budget.left) throw candidateRepo(`the repository's objects exceed ${MAX_OBJECT_COPY_BYTES} bytes; refusing to copy them`);
    budget.left -= st.size;
    out = fs.openSync(dest, C.O_WRONLY | C.O_CREAT | C.O_EXCL | C.O_NOFOLLOW, 0o444);
    const buf = Buffer.alloc(COPY_CHUNK);
    for (let pos = 0; ; ) {
      const n = fs.readSync(src, buf, 0, buf.length, pos);
      if (n === 0) break;
      if (pos + n > st.size) throw candidateRepo(`${name} grew while it was copied`);
      fs.writeSync(out, buf, 0, n);
      pos += n;
    }
    return true;
  } finally {
    closeQuietly(src);
    closeQuietly(out);
  }
}

const LOOSE_DIR = /^[0-9a-f]{2}$/;
const LOOSE_FILE = /^(?:[0-9a-f]{38}|[0-9a-f]{62})$/;
const PACK_FILE = /^pack-(?:[0-9a-f]{40}|[0-9a-f]{64})\.(?:pack|idx)$/;

/** Copy the candidate's loose and packed objects into `destObjects` (a broker-private `objects` dir). */
function copyObjectsSync(commonDir: string, destObjects: string, maxBytes: number): { copied: number; skipped: number } {
  const budget = { left: maxBytes };
  let copied = 0;
  let skipped = 0;
  const top = holdDir(commonDir);
  let objects: number | null = null;
  try {
    objects = holdSubdir(top, "objects");
    if (objects === null) throw candidateRepo(`${commonDir}/objects is missing or not a real directory`);
    for (const name of fs.readdirSync(fdPath(objects))) {
      const files = LOOSE_DIR.test(name) ? LOOSE_FILE : name === "pack" ? PACK_FILE : null;
      if (files === null) continue;
      const sub = holdSubdir(objects, name);
      if (sub === null) {
        skipped += 1;
        continue;
      }
      try {
        const dest = path.join(destObjects, name);
        fs.mkdirSync(dest, { recursive: true, mode: 0o700 });
        for (const f of fs.readdirSync(fdPath(sub))) {
          if (!files.test(f)) continue;
          if (copyFileAt(sub, f, path.join(dest, f), budget)) copied += 1;
          else skipped += 1;
        }
      } finally {
        closeQuietly(sub);
      }
    }
  } finally {
    closeQuietly(objects);
    closeQuietly(top);
  }
  return { copied, skipped };
}

/** A config value: quotes removed, escapes resolved, an unquoted `#`/`;` comment dropped. */
function configValue(raw: string): string {
  let out = "";
  let quoted = false;
  for (let i = 0; i < raw.length; i += 1) {
    const c = raw[i]!;
    if (c === "\\" && i + 1 < raw.length) {
      const n = raw[++i]!;
      out += n === "n" ? "\n" : n === "t" ? "\t" : n;
    } else if (c === '"') quoted = !quoted;
    else if (!quoted && (c === "#" || c === ";")) break;
    else out += c;
  }
  return out.trim();
}

/** Every `remote.<name>.url` in one config text, without following includes. */
function remoteUrlsIn(configText: string, name: string): string[] {
  const urls: string[] = [];
  let inRemote = false;
  for (const raw of configText.split(/\r?\n/)) {
    const line = raw.trim();
    if (line === "" || line.startsWith("#") || line.startsWith(";")) continue;
    const section = /^\[\s*([A-Za-z0-9.-]+)(?:\s+"((?:[^"\\]|\\.)*)")?\s*\]/.exec(line);
    if (section) {
      const [, sec, sub] = section;
      inRemote = sub !== undefined ? sec!.toLowerCase() === "remote" && sub.replace(/\\(.)/g, "$1") === name : sec!.toLowerCase() === `remote.${name.toLowerCase()}`;
      continue;
    }
    if (!inRemote) continue;
    const kv = /^([A-Za-z][A-Za-z0-9-]*)\s*(?:=\s*(.*))?$/.exec(line);
    if (kv && kv[1]!.toLowerCase() === "url") urls.push(configValue(kv[2] ?? ""));
  }
  return urls;
}

/** The URLs of remote `name` in the candidate's `<common>/config`, read through a held directory. */
function candidateRemoteUrlsSync(commonDir: string, name: string): string[] {
  const fd = holdDir(commonDir);
  try {
    const text = readSmallFileAt(fd, "config", MAX_CONFIG_BYTES, commonDir);
    return text === null ? [] : remoteUrlsIn(text, name);
  } finally {
    closeQuietly(fd);
  }
}

/** {@link brokerGitDirSync} as an Effect: the git dir of the work tree at `root`, resolved without running git. */
export const brokerGitDir = (root: string): Effect.Effect<string, CandidateRepoRefusal> => hardened(() => brokerGitDirSync(root));

/** {@link pinnedCommonDirSync} as an Effect: the common dir of the broker's git dir. */
export const pinnedCommonDir = (gitDir: string): Effect.Effect<string, CandidateRepoRefusal> => hardened(() => pinnedCommonDirSync(gitDir));

/** {@link copyObjectsSync} as an Effect: copy the candidate's object files into `destObjects`. */
export const copyObjects = (commonDir: string, destObjects: string, maxBytes = MAX_OBJECT_COPY_BYTES): Effect.Effect<{ copied: number; skipped: number }, CandidateRepoRefusal> =>
  hardened(() => copyObjectsSync(commonDir, destObjects, maxBytes));

/** {@link candidateRemoteUrlsSync} as an Effect: one remote's URLs from `<common>/config`. */
export const candidateRemoteUrls = (commonDir: string, name: string): Effect.Effect<string[], CandidateRepoRefusal> => hardened(() => candidateRemoteUrlsSync(commonDir, name));
