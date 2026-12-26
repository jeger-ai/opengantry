import { sha256Hex } from "#core/canonical-json.js";
import { Clock, Effect, Scope } from "effect";
import os from "node:os";
import path from "node:path";
import { GXT_ERROR } from "#core/error-codes.js";
import { isRefusal, refusal, type Refusal } from "#core/refusal.js";
import { FsService, GitService, ProcService, type FsError } from "#git/services.js";
import { trustedCageGit } from "./cage-host-git.js";
import { judgePath, type PathLaw } from "#core/path-law.js";
import { errorMessage } from "#core/user-error.js";
import { resolveCageChangesEffect, restoreFileEffect, restoreSymlinkEffect, type CageResolvedChange, type KeepCopy, restoredGitignore } from "./cage-revert.js";
import { cageReadsNoFollow, pinnedCageParent } from "./cage-write-path.js";
import { buildCagePlanEffect, type CagePlan } from "./cage-rules.js";
import { listCageScopeTree } from "./cage-scope.js";
import {
  addCageScopeEntries,
  diffCageSnapshotsEffect,
  takeCageSnapshotEffect,
  type CageChange,
  type CageEntry,
  type CageSnapshot,
  type CageSnapshotOptions,
} from "./cage-snapshot.js";

/**
 * On-disk baseline journal so a cage session killed with an uncatchable signal (`kill -9` on the wrapper)
 * leaves no protected tamper behind: the next cage invocation in the same root finds the dirty journal,
 * confirms the previous wrapper is dead, kills the descendants it recorded, restores every protected path
 * to the hash-verified baseline bytes and clears the journal before it spawns anything (MSN-0253).
 *
 * Layout (all writes are tmp + rename):
 *   journal.json    baseline entries, wrapper pid + start time, overrides, lock_deps   journal.sha256  sha256 of journal.json, and of the one before
 *   pids.json       wrapper child + descendants, refreshed while it runs      pids.sha256     sha256 of pids.json
 *   blobs/<sha256>  baseline bytes of revert-mode files that fit the snapshot caps
 * With a cage scope, out-of-scope files are not listed one by one: the journal records the scope tree (already in
 * the repository object store) and the `--allow-only` globs, and recovery rebuilds those entries from the tree.
 * A hash mismatch anywhere is a corrupt journal: cage refuses to start (`GXT_CAGE_JOURNAL_CORRUPT`, exit 2).
 */
export const CAGE_JOURNAL_DIR = "gantry-cage-journal";
/** Beside the journal: what recovery replaced or removed (MSN-0509). On the secret list, so agents may not read it. */
export const CAGE_KEPT_DIR = `${CAGE_JOURNAL_DIR}-kept`;
export const CAGE_JOURNAL_VERSION = 1;
/** Floor for the pid refresh cadence: each refresh is one `ps` listing, which must not crowd the watcher. */
export const CAGE_JOURNAL_PID_REFRESH_MIN_MS = 500;

const MANIFEST_FILE = "journal.json";
const PIDS_FILE = "pids.json";
const BLOBS_DIR = "blobs";

interface JournalEntry {
  abs: string;
  rel: string;
  rule: CageEntry["rule"];
  mode: CageEntry["mode"];
  overridden: boolean;
  type: CageEntry["type"];
  sha256: string;
  size: number;
  fileMode: number;
  linkTarget: string | null;
  /** Baseline bytes are stored under blobs/<sha256>; false for detect-only entries. */
  blob: boolean;
  /** Git blob id of an out-of-scope entry (cage scope); absent otherwise. */
  git_oid?: string;
}

interface JournalManifest {
  version: number;
  root: string;
  wrapper: TrackedPid;
  started_at: string;
  overrides: string[];
  /** `--lock-deps` for this session; absent in journals written before MSN-0275 (false). */
  lock_deps?: boolean;
  /** A `--report-only` session restores nothing, and so does its recovery (MSN-0509). */
  report_only?: boolean;
  /** `--allow-only` globs for this session; absent without a flag scope (MSN-0276). */
  allow_only?: string[];
  /** The scope tree out-of-scope entries are restored from; absent without a scope (MSN-0276). */
  scope_tree?: string;
  /** Paths present at startup whose deletion the operator accepted. */
  scope_deleted?: string[];
  /** The session's rules and targets: recovery removes a new file only where they covered it. Absent before 5.0. */
  law?: PathLaw;
  targets?: string[];
  unreadable?: string[];
  omitted?: string[];
  entries: JournalEntry[];
}

/** A pid plus its start time so a reused pid is never mistaken for the old process. */
interface TrackedPid {
  pid: number;
  start: string | null;
}

/** The journal of a running session; each step is an Effect. */
export interface CageJournal {
  dir: string;
  startedAt: string;
  /** Record the caged command and its current descendants: at spawn, then every refresh interval (see cage-run.ts). */
  refreshPids(childPid: number | null): Effect.Effect<void, never, FsService | ProcService>;
  /** `gantry cage watch` accepted a change: persist the new baseline so a kill -9 restores to it (MSN-0268). */
  replaceBaseline(baseline: CageSnapshot): Effect.Effect<void, FsError, FsService>;
  /** Clean shutdown: the session restored everything it had to, so the journal is no longer needed. */
  dispose: Effect.Effect<void, FsError, FsService>;
}

export interface CageRecovery {
  journalDir: string;
  previousPid: number;
  startedAt: string;
  restored: CageResolvedChange[];
  orphansKilled: number[];
  /** The folder with the files recovery replaced or removed, as they were; null when there were none. */
  keptIn: string | null;
  /** A newer `.cage.yaml` was replaced by the session's: it does not apply to the run that follows. */
  configReplaced: boolean;
}

export const keptNotice = (r: CageRecovery): string =>
  (r.keptIn ? `; what it replaced is kept in ${r.keptIn}` : "") + (r.configReplaced ? "; .cage.yaml is back as that session had it, so your newer one does not apply until you copy it from there" : "");

type Journaled<A> = Effect.Effect<A, Refusal | FsError, FsService | ProcService | GitService>;

// Write `<name>` and its `<name minus .json>.sha256` sidecar (each a temp file, then a rename; mode 0600). The sidecar goes
// first, with the new hash and that of the body on disk: a kill between the writes, or a failed one, leaves a matching pair.
function writeHashed(dir: string, name: string, value: unknown): Effect.Effect<void, FsError, FsService> {
  const body = Buffer.from(JSON.stringify(value), "utf8");
  const sidecar = path.join(dir, name.replace(/\.json$/, ".sha256"));
  return Effect.gen(function* () {
    const fsys = yield* FsService;
    const [hashes, now] = [yield* bytesIfPresent(sidecar), yield* bytesIfPresent(path.join(dir, name))];
    // Only a hash the sidecar holds already: a body that somebody else wrote does not become valid here.
    const onDisk = Buffer.from(hashes ?? []).toString("utf8").split("\n").find((h) => now !== null && h === sha256Hex(now)) ?? "";
    yield* fsys.writeAtomic(sidecar, `${sha256Hex(body)}\n${onDisk}\n`, { mode: 0o600 });
    yield* fsys.writeAtomic(path.join(dir, name), body, { mode: 0o600 });
  });
}

function corrupt(dir: string, detail: string): Refusal {
  return refusal(
    GXT_ERROR.CAGE_JOURNAL_CORRUPT,
    `cage: journal at ${dir} is corrupt (${detail}); refusing to start the command (fail closed)`,
    { hint: "Inspect the journal, restore protected files by hand if needed, then remove the directory to continue.", exitCode: 2 },
  );
}

/** The file's bytes, or null when nothing is there. */
function bytesIfPresent(file: string): Effect.Effect<Uint8Array | null, FsError, FsService> {
  return Effect.flatMap(Effect.service(FsService), (fsys) =>
    // eslint-disable-next-line no-restricted-syntax -- refusal-ok: NotFound is a service failure, not a refusal; an absent file was existsSync false
    Effect.catchTag(fsys.readBytes(file), "NotFound", () => Effect.succeed(null)),
  );
}

/** Read `<name>` only if its sidecar hash matches; null when the file is absent. */
function readHashed<T>(dir: string, name: string): Effect.Effect<T | null, Refusal | FsError, FsService> {
  return Effect.gen(function* () {
    const body = yield* bytesIfPresent(path.join(dir, name));
    if (body === null) return null;
    const sidecar = yield* bytesIfPresent(path.join(dir, name.replace(/\.json$/, ".sha256")));
    if (sidecar === null) return yield* Effect.fail(corrupt(dir, `${name} has no hash sidecar`));
    if (!Buffer.from(sidecar).toString("utf8").split("\n").includes(sha256Hex(body))) return yield* Effect.fail(corrupt(dir, `${name} does not match its sha256`));
    try {
      return JSON.parse(Buffer.from(body).toString("utf8")) as T;
    } catch {
      return yield* Effect.fail(corrupt(dir, `${name} is not valid JSON`));
    }
  });
}

/** A ps listing's text, or null when ps fails or cannot run (POSIX only; the callers skip Windows). */
function ps(args: string[]): Effect.Effect<string | null, never, ProcService> {
  return Effect.flatMap(Effect.service(ProcService), (proc) =>
    proc.run("ps", args).pipe(
      Effect.map((r) => (r.status === 0 ? Buffer.from(r.stdout).toString("utf8") : null)),
      // eslint-disable-next-line no-restricted-syntax -- refusal-ok: a ps that cannot run lists nothing, as a failed spawnSync did
      Effect.catch(() => Effect.succeed(null)),
    ),
  );
}

/** `ps` start time per pid (POSIX); empty on Windows or when `ps` is unavailable. */
function processStarts(pids: readonly number[]): Effect.Effect<Map<number, string>, never, ProcService> {
  if (process.platform === "win32" || pids.length === 0) return Effect.succeed(new Map());
  return Effect.map(ps(["-o", "pid=,lstart=", "-p", pids.join(",")]), (text) => {
    const out = new Map<number, string>();
    for (const line of (text ?? "").split("\n")) {
      const m = /^\s*(\d+)\s+(.+?)\s*$/.exec(line);
      if (m) out.set(Number(m[1]), m[2]!);
    }
    return out;
  });
}

function trackPids(pids: readonly number[]): Effect.Effect<TrackedPid[], never, ProcService> {
  return Effect.map(processStarts(pids), (starts) => pids.map((pid) => ({ pid, start: starts.get(pid) ?? null })));
}

/** The command and its descendants with start times from one `ps` listing (POSIX); the command alone elsewhere. */
function trackTree(childPid: number): Effect.Effect<TrackedPid[], never, ProcService> {
  if (process.platform === "win32") return Effect.succeed([{ pid: childPid, start: null }]);
  return Effect.map(ps(["-A", "-o", "pid=,ppid=,lstart="]), (text) => {
    if (text === null) return [{ pid: childPid, start: null }];
    const children = new Map<number, number[]>();
    const start = new Map<number, string>();
    for (const line of text.split("\n")) {
      const m = /^\s*(\d+)\s+(\d+)\s+(.+?)\s*$/.exec(line);
      if (!m) continue;
      const pid = Number(m[1]);
      const parent = Number(m[2]);
      start.set(pid, m[3]!);
      children.set(parent, [...(children.get(parent) ?? []), pid]);
    }
    const out: TrackedPid[] = [{ pid: childPid, start: start.get(childPid) ?? null }];
    const queue = [childPid];
    while (queue.length > 0) {
      for (const c of children.get(queue.shift()!) ?? []) {
        out.push({ pid: c, start: start.get(c) ?? null });
        queue.push(c);
      }
    }
    return out;
  });
}

/** Alive, and still the process we recorded (start time unchanged when one is known). */
function isTrackedAlive(t: TrackedPid): Effect.Effect<boolean, never, ProcService> {
  try {
    process.kill(t.pid, 0);
  } catch {
    return Effect.succeed(false);
  }
  if (t.start === null) return Effect.succeed(true);
  return Effect.map(processStarts([t.pid]), (starts) => starts.get(t.pid) === t.start);
}

/** Host-managed sessions keep the journal alongside their protected scope objects. */
export function resolveCageJournalDirEffect(root: string): Effect.Effect<string, never, GitService> {
  const host = trustedCageGit(root);
  if (host) return Effect.succeed(path.join(host.stateDir, CAGE_JOURNAL_DIR));
  return Effect.flatMap(Effect.service(GitService), (git) =>
    git.run(root, ["rev-parse", "--path-format=absolute", "--git-dir"]).pipe(
      Effect.map((r) => (r.ok ? r.stdout.trim() : "")),
      // eslint-disable-next-line no-restricted-syntax -- refusal-ok: a broken git run reads as no git dir, as gitRun did
      Effect.catchTag("GitBroken", () => Effect.succeed("")),
      Effect.map((gitDir) =>
        gitDir ? path.join(path.resolve(gitDir), CAGE_JOURNAL_DIR) : path.join(os.tmpdir(), CAGE_JOURNAL_DIR, sha256Hex(path.resolve(root)).slice(0, 16)),
      ),
    ),
  );
}

function toJournalEntry(e: CageEntry): JournalEntry {
  return {
    abs: e.abs,
    rel: e.rel,
    rule: e.rule,
    mode: e.mode,
    overridden: e.overridden,
    type: e.type,
    sha256: e.sha256,
    size: e.size,
    fileMode: e.fileMode,
    linkTarget: e.linkTarget,
    blob: e.bytes !== null,
    ...(e.git ? { git_oid: e.git.oid } : {}),
  };
}

/** Persist the baseline before the command spawns. Blobs are written first so the manifest never names a missing one. */
export function writeCageJournalEffect(
  dir: string,
  root: string,
  baseline: CageSnapshot,
  plan: CagePlan,
  opts: { lockDeps?: boolean; allowOnly?: readonly string[]; reportOnly?: boolean } = {},
): Effect.Effect<CageJournal, FsError, FsService | ProcService> {
  return Effect.gen(function* () {
    const fsys = yield* FsService;
    yield* fsys.remove(dir, { recursive: true });
    yield* fsys.makeDirectory(path.join(dir, BLOBS_DIR), { mode: 0o700 });
    const [wrapper] = yield* trackPids([process.pid]);
    const originalPaths = baseline.scopeTree ? [...baseline.entries.keys()] : [];
    const manifest: JournalManifest = {
      version: CAGE_JOURNAL_VERSION,
      root: path.resolve(root),
      wrapper: wrapper!,
      started_at: new Date(yield* Clock.currentTimeMillis).toISOString(),
      overrides: [...plan.overrides],
      law: plan.law,
      targets: plan.targets.map((t) => t.abs),
      unreadable: baseline.unreadable,
      omitted: baseline.omitted,
      lock_deps: opts.lockDeps === true,
      ...(opts.reportOnly ? { report_only: true } : {}),
      ...(opts.allowOnly && opts.allowOnly.length > 0 ? { allow_only: [...opts.allowOnly] } : {}),
      ...(baseline.scopeTree ? { scope_tree: baseline.scopeTree } : {}),
      entries: yield* journalEntries(dir, baseline),
    };
    yield* writeHashed(dir, MANIFEST_FILE, manifest);
    yield* writeHashed(dir, PIDS_FILE, { pids: [] as TrackedPid[] });
    return {
      dir,
      startedAt: manifest.started_at,
      refreshPids: (childPid) =>
        childPid
          ? Effect.flatMap(trackTree(childPid), (pids) => writeHashed(dir, PIDS_FILE, { pids })).pipe(
              // eslint-disable-next-line no-restricted-syntax -- refusal-ok: the journal dir may already be gone at shutdown; the next tick or dispose settles it
              Effect.ignore,
            )
          : Effect.void,
      replaceBaseline: (next) =>
        Effect.flatMap(journalEntries(dir, next), (entries) => {
          const deleted = originalPaths.filter((abs) => !next.entries.has(abs)).map((abs) => path.relative(root, abs));
          return writeHashed(dir, MANIFEST_FILE, { ...manifest, scope_deleted: deleted, entries });
        }),
      dispose: fsys.remove(dir, { recursive: true }),
    };
  });
}

/** Write every baseline blob not yet in the journal (blobs first, so a manifest never names a missing one). */
function journalEntries(dir: string, baseline: CageSnapshot): Effect.Effect<JournalEntry[], FsError, FsService> {
  return Effect.gen(function* () {
    const fsys = yield* FsService;
    const entries: JournalEntry[] = [];
    for (const e of baseline.entries.values()) {
      // Unchanged scope entries live in the original tree. An accepted symlink has a captured target.
      if (e.git && !e.bytes && e.linkTarget === null) continue;
      const blob = path.join(dir, BLOBS_DIR, e.sha256);
      if (e.bytes && (yield* fsys.stat(blob)) === null) yield* fsys.writeAtomic(blob, e.bytes, { mode: 0o600 });
      entries.push(toJournalEntry(e));
    }
    return entries;
  });
}

function readManifest(dir: string, root: string): Effect.Effect<JournalManifest | null, Refusal | FsError, FsService> {
  return Effect.flatMap(readHashed<JournalManifest>(dir, MANIFEST_FILE), (m) => {
    if (!m) return Effect.succeed(null);
    if (m.version !== CAGE_JOURNAL_VERSION || typeof m.wrapper?.pid !== "number" || !Array.isArray(m.entries)) {
      return Effect.fail(corrupt(dir, "unsupported or malformed manifest"));
    }
    if (m.root !== path.resolve(root)) return Effect.fail(corrupt(dir, `journal root ${m.root} is not this root`));
    return Effect.succeed(m);
  });
}

/** Load blob bytes for every entry that has one, verifying each against its recorded hash before any restore. */
function loadBaseline(dir: string, m: JournalManifest): Effect.Effect<CageSnapshot, Refusal | FsError, FsService> {
  return Effect.gen(function* () {
    const entries = new Map<string, CageEntry>();
    for (const e of m.entries) {
      // The hash proves no tampering, only that the files belong together: a forged entry must not name any path it likes.
      if (e.abs !== path.resolve(m.root, e.rel) || (e.rel.startsWith("../") && e.rule !== "git_control")) return yield* Effect.fail(corrupt(dir, `entry ${e.rel} points outside this root`));
      let bytes: Buffer | null = null;
      if (e.blob) {
        const stored = yield* bytesIfPresent(path.join(dir, BLOBS_DIR, e.sha256));
        if (stored === null) return yield* Effect.fail(corrupt(dir, `blob ${e.sha256} for ${e.rel} is missing`));
        bytes = Buffer.from(stored);
        if (sha256Hex(bytes) !== e.sha256) return yield* Effect.fail(corrupt(dir, `blob for ${e.rel} does not match its sha256`));
      }
      const { blob: _blob, git_oid: oid, ...rest } = e;
      entries.set(e.abs, { ...rest, bytes, ...(oid ? { git: { root: m.root, oid } } : {}) });
    }
    return { entries, scopeTree: m.scope_tree ?? null, unreadable: m.unreadable ?? [], omitted: m.omitted ?? [], scopeFailure: Effect.void };
  });
}

function killOrphans(dir: string): Journaled<number[]> {
  return Effect.gen(function* () {
    const pids = (yield* readHashed<{ pids: TrackedPid[] }>(dir, PIDS_FILE))?.pids ?? [];
    if (process.platform === "win32") return [];
    const killed: number[] = [];
    // Descendants are listed after the child by refreshPids; kill deepest first so nothing respawns.
    for (const t of [...pids].reverse()) {
      if (!(yield* isTrackedAlive(t))) continue;
      try {
        process.kill(t.pid, "SIGKILL");
        killed.push(t.pid);
      } catch {
        // gone between the check and the kill
      }
    }
    return killed;
  });
}

function recoveryFailed(dir: string, detail: string): Refusal {
  return refusal(
    GXT_ERROR.CAGE_RECOVERY_FAILED,
    `cage: could not restore the interrupted session (${detail}). Recovery journal retained at ${dir}.`,
    { hint: "Resolve the filesystem error and retry recovery.", exitCode: 2 },
  );
}

/** Reestablish the recorded config before any code opens its working-tree path. */
function restoreJournalConfig(root: string, dir: string, baseline: CageSnapshot, keep: KeepCopy): Effect.Effect<void, Refusal, FsService> {
  const file = path.join(root, ".cage.yaml");
  const config = baseline.entries.get(file);
  const restore = Effect.scoped(
    Effect.gen(function* () {
      const target = yield* pinnedCageParent(file, false);
      yield* keep(target, ".cage.yaml", config);
      if (!config) return yield* (yield* FsService).remove(target);
      if (config.type === "symlink" && config.linkTarget !== null) return yield* restoreSymlinkEffect(target, config.linkTarget);
      if (config.bytes) return yield* restoreFileEffect(target, config, config.bytes);
      return yield* Effect.fail(corrupt(dir, "missing baseline for .cage.yaml"));
    }),
  );
  // eslint-disable-next-line no-restricted-syntax -- refusal-ok: a corrupt journal stays that refusal; a file-system failure is the recovery refusal, as the catch was
  return Effect.catch(restore, (err) => Effect.fail(isRefusal(err) ? err : recoveryFailed(dir, `.cage.yaml: ${errorMessage(err)}`)));
}

/** Say on stderr that a session ended without its last restore: the journal it leaves decides over later edits. */
export const journalLeft = (dir: string, startedAt: string, reportOnly = false): void =>
  void process.stderr.write(`cage: the last check failed, so protected changes may be left in place. ${reportOnly ? "This session only reports: the next cage run restores nothing" : `The next cage run in this repository puts back the state of ${startedAt} and keeps copies of what it replaces. To keep the files as they are now, remove ${dir} first`}.\n`);

/**
 * Remove a start lock whose process is gone (MSN-0523). One process at a time clears a given lock, and only while the file
 * still holds what it read: so two cages that start now never remove each other's. One killed while it cleared is cleared too.
 */
const clearAbandonedLock = (lock: string): Effect.Effect<void, never, FsService | ProcService> =>
  Effect.gen(function* () {
    const fsys = yield* FsService;
    const text = yield* fsys.readText(lock);
    const { token, pid } = yield* Effect.try(() => JSON.parse(text) as { token: string; pid: number });
    if (!Number.isInteger(pid) || pid <= 0 || typeof token !== "string" || !/^[\w-]+$/.test(token) || (yield* isTrackedAlive({ pid, start: null }))) return;
    yield* Effect.andThen(clearAbandonedLock(`${lock}.${token}`), fsys.lockScoped(`${lock}.${token}`));
    if ((yield* fsys.readText(lock)) === text) yield* fsys.remove(lock);
    // eslint-disable-next-line no-restricted-syntax -- refusal-ok: the lock that stays is refused right after this, by name
  }).pipe(Effect.scoped, Effect.ignore);

/**
 * Recovery, baseline and journal of one session at a time: two that start together would each miss the other's journal,
 * and the first to end would remove it (MSN-0518). What `start` opens lives on in the caller's scope.
 */
export function startCageAlone<A, E, R>(dir: string, start: Effect.Effect<A, E, R | Scope.Scope>): Effect.Effect<A, E | Refusal | FsError, R | FsService | ProcService | Scope.Scope> {
  const lock = `${dir}.lock`;
  return Effect.gen(function* () {
    const fsys = yield* FsService;
    const session = yield* Effect.scope;
    yield* fsys.makeDirectory(path.dirname(dir), { mode: 0o700 });
    yield* clearAbandonedLock(lock);
    // eslint-disable-next-line no-restricted-syntax -- refusal-ok: only the lock's own failure, which becomes the refusal
    const held = Effect.catchTag(fsys.lockScoped(lock), "Locked", () =>
      Effect.fail(refusal(GXT_ERROR.CAGE_SESSION_ACTIVE, `cage: another cage session is starting here; try again in a moment. If none is running, remove ${lock}`, { exitCode: 2 })),
    );
    return yield* Effect.scoped(Effect.andThen(held, Scope.provide(start, session)));
  });
}

/**
 * Recover from a journal left by a session that did not shut down. Null when there is no journal. Fails closed (exit 2)
 * when the journal is corrupt or the previous wrapper is still running.
 */
export function recoverCageJournalEffect(root: string, dir: string, snap: CageSnapshotOptions): Journaled<CageRecovery | null> {
  let keptIn: string | null = null;
  return Effect.gen(function* () {
    // Outside git the folder lies in the shared temp dir under a predictable name: another user may have made it.
    const owner = (yield* (yield* FsService).info(dir))?.uid ?? -1;
    if (owner !== -1 && process.getuid && owner !== process.getuid()) return yield* Effect.fail(corrupt(dir, "it belongs to another user"));
    const m = yield* readManifest(dir, root);
    if (!m) return null;
    if (yield* isTrackedAlive(m.wrapper)) {
      return yield* Effect.fail(refusal(
        GXT_ERROR.CAGE_SESSION_ACTIVE,
        `cage: another cage session (pid ${String(m.wrapper.pid)}, started ${m.started_at}) is still running in ${root}; refusing to start a second one`,
        { hint: "Finish or stop the other session first.", exitCode: 2 },
      ));
    }
    const baseline = yield* loadBaseline(dir, m);
    const orphansKilled = yield* killOrphans(dir);
    const recovered = { journalDir: dir, previousPid: m.wrapper.pid, startedAt: m.started_at, orphansKilled };
    if (m.report_only) return yield* Effect.as((yield* FsService).remove(dir, { recursive: true }), { ...recovered, restored: [], keptIn, configReplaced: false });
    // The next run may come days later: whatever recovery replaces may be the user's own work by now.
    const keptRoot = path.join(path.dirname(dir), CAGE_KEPT_DIR);
    const there = yield* (yield* FsService).info(keptRoot);
    if (there && (there.kind !== "directory" || there.uid !== owner)) return yield* Effect.fail(recoveryFailed(dir, `${keptRoot} is not a folder of yours`));
    const kept = `${keptRoot}/${m.started_at.replace(/[:.]/g, "-")}-${String(yield* Clock.currentTimeMillis)}`;
    const keep: KeepCopy = (from, rel, baselineEntry) =>
      Effect.gen(function* () {
        const fsys = yield* FsService;
        const to = path.join(kept, rel.replaceAll("../", "__/"));
        const kind = (yield* fsys.info(from))?.kind;
        const link = kind === "symlink" ? yield* fsys.readLink(from) : null;
        const bytes = kind === "file" ? yield* Effect.scoped(Effect.flatMap(fsys.openRegularScoped(from, { noFollow: cageReadsNoFollow() }), (f) => f.read)) : null;
        if ((link === null && bytes === null) || (link !== null && link === baselineEntry?.linkTarget) || (bytes && baselineEntry?.bytes && Buffer.compare(baselineEntry.bytes, bytes) === 0)) return;
        yield* fsys.makeDirectory(path.dirname(to), { mode: 0o700 });
        yield* bytes ? fsys.writeAtomic(to, bytes, { mode: 0o600 }) : fsys.makeSymlink(link!, to);
        keptIn = kept;
      });
    yield* restoreJournalConfig(root, dir, baseline, keep);
    const configReplaced = keptIn !== null;
    const plan = yield* buildCagePlanEffect(root, { overrides: m.overrides, lockDeps: m.lock_deps === true, allowOnly: m.allow_only });
    if (m.scope_tree && plan.scope) addCageScopeEntries(plan, baseline.entries, yield* listCageScopeTree(root, m.scope_tree));
    for (const rel of m.scope_deleted ?? []) baseline.entries.delete(path.join(root, rel));
    // Today's plan may cover more than the session's did (a new built-in rule, zone or hooks path): such a file has no
    // baseline entry but is not new, so it stays (MSN-0500). A journal of 4.x names no rules: nothing is removed.
    const covered = (c: CageChange): boolean =>
      c.rel.startsWith("../") ? (m.targets ?? []).some((t) => c.abs === t || c.abs.startsWith(t + path.sep)) : m.law !== undefined && judgePath(m.law, c.rel) !== null;
    const pass = Effect.flatMap(takeCageSnapshotEffect(plan, { ...snap, keepBytes: false, scopeBaselineTree: m.scope_tree }), (current) =>
      Effect.gen(function* () {
        const changes = (yield* diffCageSnapshotsEffect(baseline, current)).map((c) => (c.kind === "added" && !covered(c) ? { ...c, mode: "report" as const } : c));
        return yield* resolveCageChangesEffect(changes, { reportOnly: false, keep });
      }),
    );
    const restored = yield* pass;
    // As at the end of a session: a restored `.gitignore` or git config can show files this scan could not see.
    if (plan.scope && restored.some(restoredGitignore)) restored.push(...(yield* pass).filter((c) => !restored.some((r) => r.abs === c.abs)));
    const failed = restored.filter((change) => change.outcome === "revert_failed" || change.outcome === "detect_only");
    if (failed.length) return yield* Effect.fail(recoveryFailed(dir, failed.map((change) => `${change.rel}: ${change.errorCode ?? change.outcome}`).join(", ")));
    yield* (yield* FsService).remove(dir, { recursive: true });
    return { ...recovered, restored, keptIn, configReplaced };
  }).pipe(Effect.onError(() => Effect.sync(() => void (keptIn && process.stderr.write(`cage: recovery stopped; what it replaced so far is kept in ${keptIn}\n`)))));
}
