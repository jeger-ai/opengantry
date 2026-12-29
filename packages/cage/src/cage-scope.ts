import { Effect, type Scope } from "effect";
import fs from "node:fs";
import path from "node:path";
import { GXT_ERROR, type GxtErrorCode } from "#core/error-codes.js";
import { refusal, type Refusal } from "#core/refusal.js";
import { FsService, GitService, ProcService, type FsError } from "#git/services.js";
import { normalizeCageRelPath } from "./cage-config.js";
import { patternCoversPath } from "#core/path-glob.js";
import { cageGit, trustedCageGit } from "./cage-host-git.js";
import { captureRawScopeTree, listRawScopeTree, readRawScopeBlob } from "./cage-scope-raw.js";

/**
 * Baseline for a cage scope (`.cage.yaml` `allow_only:`, `--allow-only`; ADR-0048 decision 10). Everything git
 * would track outside the allowed area is protected, which is usually most of the repository: far too much to
 * hold in memory. Instead the working tree (tracked files and untracked files that are not gitignored, uncommitted
 * edits included) is written as a tree, through a temporary index, to an object store of the cage's own in the git
 * folder. The real index, objects, HEAD and refs are never touched. Changes are found by comparing blob ids; a restore reads the blob back
 * through the checkout filters. Trusted Git sessions instead select paths through a private index and
 * store the original working-tree bytes in host custody.
 */

/**
 * Globs from `.cage.yaml` `allow_only:` and from `--allow-only`. A path is in scope only when it matches a glob
 * of every list that is set, so neither source can widen the other.
 */
export interface CageScope {
  config: string[] | null;
  flag: string[] | null;
  /** `--allow-new`: folders where files that were not there at the start are in scope too (MSN-0539). */
  allowNew?: string[];
  /** For the push guard: the commit checked out when the session started, "" when there was none. */
  from?: string;
}

/** Whether a path lies in an `--allow-new` folder (a name, no pattern), and inside `.cage.yaml` `allow_only:` when that is set. */
export const mayAddTo = (scope: CageScope | null, rel: string): boolean =>
  (scope?.allowNew ?? []).some((dir) => rel.startsWith(`${dir}/`)) && (scope?.config ?? [rel]).some((g) => patternCoversPath(g, rel));

/** Whether a path is new to `there`: not one of them, and neither below the name of one nor a folder that held one. */
export function newTo(there: Iterable<string>): (file: string) => boolean {
  const [names, folders] = [new Set(there), new Set<string>()];
  const above = (file: string): string[] => (path.dirname(file) === file ? [] : [path.dirname(file), ...above(path.dirname(file))]);
  for (const name of names) for (const dir of above(name)) folders.add(dir);
  return (file) => !names.has(file) && !folders.has(file) && !above(file).some((dir) => names.has(dir));
}

/** {@link newTo} the files of a commit; null when git cannot list them, so that nothing passes as new. */
export const newToCommit = (root: string, commit: string): Effect.Effect<((file: string) => boolean) | null, never, GitService> =>
  commit === "" ? Effect.succeed(() => true) : Effect.map(cageGit(root, ["--no-replace-objects", "ls-tree", "-r", "-z", "--full-tree", "--name-only", commit]), (r) => (r.ok ? newTo(r.stdout.split("\0").filter(Boolean)) : null));

/** `--allow-only` or `--allow-new` values, normalized; null when none were given. */
export function parseCageScopeFlag(raw: readonly string[] | undefined, name = "--allow-only"): string[] | null {
  if (!raw || raw.length === 0) return null;
  return raw.map((g) => {
    const value = normalizeCageRelPath(g);
    if (!value) {
      throw refusal(
        GXT_ERROR.CAGE_SCOPE_INVALID,
        `cage: ${name} ${g}: expected a root-relative glob without ".." or a leading "/"`,
        { exitCode: 2 },
      );
    }
    return value;
  });
}

/** One file in a scope tree. */
export interface CageScopeFile {
  /** Root-relative POSIX path. */
  rel: string;
  /** Git blob id. */
  oid: string;
  type: "file" | "symlink";
  fileMode: number;
  /** Metadata already computed by the trusted raw scan. */
  raw?: { sha256: string; size: number; linkTarget: string | null };
}

export interface CageScopeTree {
  tree: string;
  files: CageScopeFile[];
}

const MAX_BUFFER = 512 * 1024 * 1024;
type TrustedScopeGit = NonNullable<ReturnType<typeof trustedCageGit>>;

/** What the scope's steps need: git for the tree, the trusted host's git, and files for the index and the baseline. */
export type CageScopeIo = GitService | ProcService | FsService;
type ScopeStep<A> = Effect.Effect<A, Refusal | FsError, CageScopeIo>;

function scopeError(code: GxtErrorCode, message: string, hint?: string): Refusal {
  return refusal(code, `cage: ${message}`, { hint, exitCode: 2 });
}

const gitFailed = (what: string, reason: string): Refusal =>
  scopeError("GXT_CAGE_SCOPE_GIT_FAILED", `scope: ${what} failed: ${reason}`);

/**
 * The cage's own object store, one per work tree (one cage runs at a time): `base` holds the baseline, `now` what later
 * checks add. git reads them and the repository's store, and writes to one of them, so `.git/objects` stays as it is.
 * It lies in the journal's folder: a recovery reads the baseline from it, and it goes when the journal goes.
 */
interface ScopeStore {
  dir: string;
  /** The repository's alternates, then its store: git follows a chain only so far, and one level less behind the store. */
  repository: string[];
}
const stores = new Map<string, ScopeStore>();

/** A path in git's C quotes: octal bytes and one-letter escapes. */
const C_ESCAPES: Record<string, string> = { a: "\x07", b: "\b", f: "\f", n: "\n", r: "\r", t: "\t", v: "\v" };
const unquoted = (line: string): string =>
  Buffer.from(Buffer.from(line).toString("latin1").slice(1, -1).replace(/\\([0-7]{3}|.)/g, (_, c: string) => (c.length === 3 ? String.fromCharCode(parseInt(c, 8)) : (C_ESCAPES[c] ?? c))), "latin1").toString("utf8");

function storeOf(root: string): Effect.Effect<ScopeStore, Refusal, GitService> {
  return Effect.gen(function* () {
    let store = stores.get(root);
    if (!store) {
      const where = (...what: string[]) => Effect.map(git(root, ["rev-parse", "--path-format=absolute", ...what], { plain: true }), (out) => out.toString("utf8").replace(/\n$/, ""));
      const objects = yield* where("--git-path", "objects");
      const alternates = path.join(objects, "info", "alternates");
      const next = fs.existsSync(alternates) ? fs.readFileSync(alternates, "utf8").split("\n").filter((l) => l && !l.startsWith("#")) : [];
      const dir = path.join(yield* where("--git-dir"), "gantry-cage-journal", "objects");
      stores.set(root, (store = { dir, repository: [...next.map((l) => path.resolve(objects, l.startsWith('"') ? unquoted(l) : l)), objects] }));
    }
    for (const part of ["base", "now"]) fs.mkdirSync(path.join(store.dir, part), { recursive: true, mode: 0o700 });
    return store;
  });
}

/** A git run the scope relies on; a failed or cut-short run (MSN-0389) is a refusal. `plain`: without the cage's store. */
function git(root: string, args: string[], opts: { indexFile?: string; plain?: boolean; baseline?: boolean } = {}): Effect.Effect<Buffer, Refusal, GitService> {
  return Effect.gen(function* () {
    const store = opts.plain ? null : yield* storeOf(root);
    // The baseline never leans on `now`, which can be emptied: git does not write what it finds elsewhere.
    const [into, ...others] = opts.baseline ? ["base"] : ["now", "base"];
    const r = yield* (yield* GitService)
      .runBytes(root, ["--no-replace-objects", ...args], { maxBuffer: MAX_BUFFER, ...(opts.indexFile ? { indexFile: opts.indexFile } : {}), ...(store ? { objects: { dir: path.join(store.dir, into!), also: [...others.map((o) => path.join(store.dir, o)), ...store.repository] } } : {}) })
      // eslint-disable-next-line no-restricted-syntax -- refusal-ok: git that cannot run (spawn, maxBuffer) is the scope's git refusal, as before
      .pipe(Effect.mapError((e) => gitFailed(`git ${args[0] ?? ""}`, e.message.split("\n")[0] ?? "")));
    if (!r.ok) return yield* Effect.fail(gitFailed(`git ${args[0] ?? ""}`, r.stderr.trim().split("\n")[0] || `exit ${String(r.status)}`));
    return Buffer.from(r.stdout);
  });
}

function trustedScopeGit(context: TrustedScopeGit, indexFile: string, args: string[]): Effect.Effect<string, Refusal, ProcService> {
  const argv = ["--no-pager", `--git-dir=${context.gitDir}`, `--work-tree=${context.root}`, "-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null", ...args];
  const env = {
    PATH: "/usr/bin:/bin",
    LC_ALL: "C",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_NO_REPLACE_OBJECTS: "1",
    GIT_OPTIONAL_LOCKS: "0",
    GIT_INDEX_FILE: indexFile,
  };
  return Effect.gen(function* () {
    const what = `trusted git ${args[0] ?? ""}`;
    const r = yield* (yield* ProcService)
      .run("/usr/bin/git", argv, { cwd: context.root, env, maxBuffer: MAX_BUFFER })
      // eslint-disable-next-line no-restricted-syntax -- refusal-ok: a trusted git that cannot run is the scope's git refusal, as before
      .pipe(Effect.mapError((e) => gitFailed(what, e.message)));
    if (r.status !== 0) return yield* Effect.fail(gitFailed(what, new TextDecoder().decode(r.stderr).trim().split("\n")[0] || `exit ${String(r.status)}`));
    return yield* Effect.try({ try: () => new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(r.stdout), catch: (e) => gitFailed(what, String(e)) });
  });
}

function trustedPaths(context: TrustedScopeGit, indexFile: string): Effect.Effect<string[], Refusal, ProcService> {
  return Effect.gen(function* () {
    const tracked = new Set<string>();
    for (const record of (yield* trustedScopeGit(context, indexFile, ["ls-files", "--stage", "-z"])).split("\0")) {
      if (record && !record.startsWith("160000 ")) tracked.add(record.slice(record.indexOf("\t") + 1));
    }
    for (const rel of (yield* trustedScopeGit(context, indexFile, ["ls-files", "--others", "--exclude-standard", "-z"])).split("\0")) {
      if (rel && !rel.endsWith("/")) tracked.add(rel);
    }
    return [...tracked].sort();
  });
}

/** The scope needs a git work tree at the cage root; anything else fails closed before the command runs. */
export function assertCageScopeGitRoot(root: string): ScopeStep<void> {
  return Effect.gen(function* () {
    const trusted = trustedCageGit(root);
    if (trusted) {
      yield* trustedScopeGit(trusted, trusted.indexFile, ["rev-parse", "--show-toplevel"]);
      return;
    }
    const fsys = yield* FsService;
    const r = yield* (yield* GitService).run(root, ["rev-parse", "--show-toplevel"]).pipe(
      // eslint-disable-next-line no-restricted-syntax -- refusal-ok: git that cannot run means no work tree, refused below as before
      Effect.catch(() => Effect.succeed(null)),
    );
    const top = r?.ok ? r.stdout.trim() : "";
    const real = (p: string) => fsys.realPath(p).pipe(Effect.map((x) => path.resolve(x)));
    if (!top || (yield* real(top)) !== (yield* real(root))) {
      return yield* Effect.fail(
        scopeError(
          "GXT_CAGE_SCOPE_NOT_GIT",
          "scope (allow_only / --allow-only) needs a git work tree at the cage root; the command was not run",
          "Run it from the top of a git repository, or drop the scope.",
        ),
      );
    }
  });
}

/**
 * A temporary index seeded from the real one, so the first `git add -A` only hashes what changed; its directory is
 * removed when the scope closes.
 */
export function cageScopeIndex(root: string): Effect.Effect<string, Refusal | FsError, CageScopeIo | Scope.Scope> {
  return Effect.gen(function* () {
    const fsys = yield* FsService;
    const trusted = trustedCageGit(root);
    const real = trusted?.indexFile ?? (yield* git(root, ["rev-parse", "--path-format=absolute", "--git-path", "index"], { plain: true })).toString("utf8").trim();
    const file = path.join(yield* fsys.mkdtempScoped("gantry-cage-scope-", trusted?.stateDir), "index");
    // No index yet (fresh repository): git starts an empty one. A trusted session fails on anything else.
    const bytes = yield* fsys.readBytes(real).pipe(
      // eslint-disable-next-line no-restricted-syntax -- refusal-ok: an index that cannot be copied is started empty, as the catch was; a trusted session still fails
      Effect.catch((e) => (trusted && e._tag !== "NotFound" ? Effect.fail(e) : Effect.succeed(null))),
    );
    if (bytes) yield* fsys.writeAtomic(file, bytes);
    return file;
  });
}

const MODE: Record<string, { type: CageScopeFile["type"]; fileMode: number } | undefined> = {
  "100644": { type: "file", fileMode: 0o644 },
  "100755": { type: "file", fileMode: 0o755 },
  "120000": { type: "symlink", fileMode: 0o777 },
};

/** Entries of `tree`, recursively; gitlinks (submodules) are left out. */
function listTree(root: string, tree: string): Effect.Effect<CageScopeFile[], Refusal, GitService> {
  return Effect.map(git(root, ["ls-tree", "-r", "-z", "--full-tree", tree]), (out) => {
    const files: CageScopeFile[] = [];
    for (const rec of out.toString("utf8").split("\0")) {
      if (!rec) continue;
      const tab = rec.indexOf("\t");
      const [mode, kind, oid] = rec.slice(0, tab).split(" ");
      const m = MODE[mode ?? ""];
      if (kind !== "blob" || !m || !oid) continue;
      files.push({ rel: rec.slice(tab + 1), oid, ...m });
    }
    return files;
  });
}

/** Listing cache: a tree id names its content, so an unchanged tree is never listed twice. */
const listings = new Map<string, CageScopeFile[]>();

/** The trusted raw scan: the original bytes in host custody (cage-scope-raw, synchronous node:fs by owner decision). */
function captureTrusted(trusted: TrustedScopeGit, indexFile: string, opts: { persist?: boolean; baselineTree?: string }): ScopeStep<CageScopeTree> {
  return Effect.gen(function* () {
    const fsys = yield* FsService;
    const paths = new Set(yield* trustedPaths(trusted, indexFile));
    const baselineFile = path.join(path.dirname(indexFile), "baseline-tree");
    // eslint-disable-next-line no-restricted-syntax -- refusal-ok: no recorded baseline tree yet is the absent case, as existsSync was
    const baselineTree = opts.baselineTree ?? (yield* fsys.readText(baselineFile).pipe(Effect.catchTag("NotFound", () => Effect.succeed(null))));
    if (baselineTree) {
      for (const entry of yield* Effect.sync(() => listRawScopeTree(trusted.stateDir, baselineTree))) paths.add(entry.rel);
    }
    const persist = opts.persist !== false;
    const result = yield* Effect.sync(() => captureRawScopeTree(trusted.root, trusted.stateDir, [...paths].sort(), persist));
    if (persist) yield* fsys.writeAtomic(baselineFile, result.tree, { mode: 0o600 });
    return result;
  });
}

/** A long session rewrites files again and again: over the limit, drop what the checks added and go on from the baseline's index. */
function emptyStore(root: string, indexFile: string, maxKib: number): Effect.Effect<void, Refusal, GitService> {
  return Effect.gen(function* () {
    const counted = (yield* git(root, ["count-objects", "-v"])).toString("utf8"); // git packs a large file at once
    const kib = [...counted.matchAll(/^size(?:-pack)?: (\d+)$/gm)].reduce((n, m) => n + Number(m[1]), 0);
    if (kib <= maxKib || !fs.existsSync(`${indexFile}.base`)) return;
    fs.copyFileSync(`${indexFile}.base`, indexFile);
    fs.rmSync(path.join((yield* storeOf(root)).dir, "now"), { recursive: true, force: true });
    listings.clear();
  });
}

/**
 * Write the working tree as a git tree through `indexFile` (a temporary index, never the real one) and list it.
 * Honours .gitignore, so ignored files are not in it.
 */
export function captureCageScopeTree(root: string, indexFile: string, opts: { persist?: boolean; baselineTree?: string; maxKib?: number } = {}): ScopeStep<CageScopeTree> {
  const trusted = trustedCageGit(root);
  if (trusted) return captureTrusted(trusted, indexFile, opts);
  return Effect.gen(function* () {
    // The index is this session's own: a lock in it is left by a git that died, and would stop every later check.
    yield* (yield* FsService).remove(`${indexFile}.lock`);
    const baseline = opts.persist === true || !fs.existsSync(`${indexFile}.base`); // a session's first tree, also when it only reports
    // Without a journal the store is what a session left that never started.
    const dir = (yield* storeOf(root)).dir;
    if (baseline && !fs.existsSync(path.join(path.dirname(dir), "journal.json"))) fs.rmSync(dir, { recursive: true, force: true });
    if (opts.maxKib && !baseline) yield* emptyStore(root, indexFile, opts.maxKib);
    // A nested repository without a commit (`git init` in a new folder) cannot be added and must not stop the check;
    // anything else git could not add would hide a change, so it still fails.
    // eslint-disable-next-line no-restricted-syntax -- refusal-ok: the failure stands unless the leftovers are only such folders
    yield* Effect.catch(git(root, ["add", "-A", "--ignore-errors", "--", "."], { indexFile, baseline }), (failed) =>
      Effect.flatMap(git(root, ["ls-files", "-z", "--modified", "--others", "--exclude-standard"], { indexFile }), (left) => {
        const rest = left.toString("utf8").split("\0").filter(Boolean);
        return rest.length > 0 && rest.every((p) => p.endsWith("/")) ? Effect.void : Effect.fail(failed);
      }),
    );
    const tree = (yield* git(root, ["write-tree"], { indexFile, baseline })).toString("utf8").trim();
    const key = `${root}\0${tree}`;
    let files = listings.get(key);
    if (!files) {
      files = yield* listTree(root, tree);
      listings.clear();
      listings.set(key, files);
    }
    if (baseline) fs.copyFileSync(indexFile, `${indexFile}.base`);
    return { tree, files };
  });
}

/** What git leaves out now (ignored paths, folders with their own repository), absolute: visible later, it is not new. */
export function cageScopeOmitted(root: string, indexFile: string): ScopeStep<string[]> {
  return Effect.gen(function* () {
    const trusted = trustedCageGit(root);
    const list = function* (...args: string[]) {
      const out = trusted ? yield* trustedScopeGit(trusted, indexFile, ["ls-files", "-z", ...args]) : (yield* git(root, ["ls-files", "-z", ...args], { indexFile })).toString("utf8");
      return out.split("\0").filter(Boolean);
    };
    // git lists an ignored folder alone, but one that only happens to hold ignored files with those files: it is not ignored.
    const ignored = (yield* list("--others", "--ignored", "--exclude-standard", "--directory")).sort().filter((p, i, all) => !(p.endsWith("/") && all[i + 1]?.startsWith(p)));
    const loose = (yield* list("--others", "--exclude-standard")).filter((l) => l.endsWith("/"));
    const linked = (yield* list("--stage")).filter((l) => l.startsWith("160000 ")).map((l) => l.slice(l.indexOf("\t") + 1));
    return [...ignored, ...loose, ...linked].map((p) => path.resolve(root, p));
  });
}

/** The files of a tree recorded earlier (journal recovery). */
export function listCageScopeTree(root: string, tree: string): Effect.Effect<CageScopeFile[], Refusal, GitService> {
  const trusted = trustedCageGit(root);
  if (trusted) return Effect.sync(() => listRawScopeTree(trusted.stateDir, tree));
  return listTree(root, tree);
}

/** The original raw bytes for trusted sessions, otherwise a blob as Git checkout would write it. */
export function readCageScopeBlob(root: string, rel: string, oid: string): Effect.Effect<Buffer, Refusal, GitService> {
  const trusted = trustedCageGit(root);
  if (trusted) return Effect.sync(() => readRawScopeBlob(trusted.stateDir, oid));
  return git(root, ["cat-file", "--filters", `--path=${rel}`, oid]);
}
