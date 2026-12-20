// MSN-0468 (#400 S4.2a): the journal on Effect: its files through FsService, the ps listings through ProcService, the
// git dir through GitService, started_at from Clock. The sync names stay as bridges for cage-watch-run and the tests
// until S4.3 ports them; the snapshot, revert and plan modules it calls are still synchronous (S4.2b, S4.3, S4.5).
import { Clock, Effect } from "effect";
import crypto from "node:crypto";
import os from "node:os";
import path from "node:path";
import { runBridgeSync } from "#core/run-bridge.js";
import { isRefusal, type Refusal } from "#core/refusal.js";
import { bridgePlatform } from "#git/bridge-platform.js";
import { FsService, GitService, ProcService, type FsError } from "#git/services.js";
import { trustedCageGit } from "./cage-host-git.js";
import { errorMessage, GantryUserError } from "#core/user-error.js";
import { resolveCageChangesEffect, restoreFileEffect, restoreSymlinkEffect, type CageResolvedChange } from "./cage-revert.js";
import { pinnedCageParent } from "./cage-write-path.js";
import { buildCagePlan } from "./cage-rules.js";
import { listCageScopeTree } from "./cage-scope.js";
import {
  addCageScopeEntries,
  diffCageSnapshotsEffect,
  takeCageSnapshotEffect,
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
 *   journal.json    baseline entries, wrapper pid + start time, overrides, lock_deps   journal.sha256  sha256 of journal.json
 *   pids.json       wrapper child + descendants, refreshed while it runs      pids.sha256     sha256 of pids.json
 *   blobs/<sha256>  baseline bytes of revert-mode files that fit the snapshot caps
 * With a cage scope, out-of-scope files are not listed one by one: the journal records the scope tree (already in
 * the repository object store) and the `--allow-only` globs, and recovery rebuilds those entries from the tree.
 * A hash mismatch anywhere is a corrupt journal: cage refuses to start (`GXT_CAGE_JOURNAL_CORRUPT`, exit 2).
 */
export const CAGE_JOURNAL_DIR = "gantry-cage-journal";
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
  /** `--allow-only` globs for this session; absent without a flag scope (MSN-0276). */
  allow_only?: string[];
  /** The scope tree out-of-scope entries are restored from; absent without a scope (MSN-0276). */
  scope_tree?: string;
  /** Paths present at startup whose deletion the operator accepted. */
  scope_deleted?: string[];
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
  /** Record the caged command and its current descendants: at spawn, then every refresh interval (see cage-run.ts). */
  refreshPids(childPid: number | null): Effect.Effect<void, never, FsService | ProcService>;
  /** `gantry cage watch` accepted a change: persist the new baseline so a kill -9 restores to it (MSN-0268). */
  replaceBaseline(baseline: CageSnapshot): Effect.Effect<void, FsError, FsService>;
  /** Clean shutdown: the session restored everything it had to, so the journal is no longer needed. */
  dispose: Effect.Effect<void, FsError, FsService>;
}

/** {@link CageJournal} with synchronous steps, for the callers that are not ported yet. */
export interface CageJournalHandle {
  dir: string;
  refreshPids(childPid: number | null): void;
  replaceBaseline(baseline: CageSnapshot): void;
  dispose(): void;
}

export interface CageRecovery {
  journalDir: string;
  previousPid: number;
  startedAt: string;
  restored: CageResolvedChange[];
  orphansKilled: number[];
}

type Journaled<A> = Effect.Effect<A, Refusal | FsError, FsService | ProcService>;

function sha256Hex(data: Uint8Array | string): string {
  return crypto.createHash("sha256").update(data).digest("hex");
}

/** A step of a module that is still synchronous: a refusal it throws fails, anything else stays the defect it was. */
function syncStep<A>(f: () => A): Effect.Effect<A, Refusal> {
  return Effect.suspend(() => {
    try {
      return Effect.succeed(f());
    } catch (e) {
      return isRefusal(e) ? Effect.fail(e) : Effect.die(e);
    }
  });
}

/** Write `<name>` and its `<name minus .json>.sha256` sidecar (each a temp file, then a rename; mode 0600). */
function writeHashed(dir: string, name: string, value: unknown): Effect.Effect<void, FsError, FsService> {
  const body = Buffer.from(JSON.stringify(value), "utf8");
  return Effect.flatMap(Effect.service(FsService), (fsys) =>
    Effect.andThen(
      fsys.writeAtomic(path.join(dir, name), body, { mode: 0o600 }),
      fsys.writeAtomic(path.join(dir, name.replace(/\.json$/, ".sha256")), `${sha256Hex(body)}\n`, { mode: 0o600 }),
    ),
  );
}

function corrupt(dir: string, detail: string): GantryUserError {
  return new GantryUserError(
    "GXT_CAGE_JOURNAL_CORRUPT",
    `cage: journal at ${dir} is corrupt (${detail}); refusing to start the command (fail closed)`,
    "Inspect the journal, restore protected files by hand if needed, then remove the directory to continue.",
    2,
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
    if (Buffer.from(sidecar).toString("utf8").trim() !== sha256Hex(body)) return yield* Effect.fail(corrupt(dir, `${name} does not match its sha256`));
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
  overrides: readonly string[],
  opts: { lockDeps?: boolean; allowOnly?: readonly string[] } = {},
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
      overrides: [...overrides],
      lock_deps: opts.lockDeps === true,
      ...(opts.allowOnly && opts.allowOnly.length > 0 ? { allow_only: [...opts.allowOnly] } : {}),
      ...(baseline.scopeTree ? { scope_tree: baseline.scopeTree } : {}),
      entries: yield* journalEntries(dir, baseline),
    };
    yield* writeHashed(dir, MANIFEST_FILE, manifest);
    yield* writeHashed(dir, PIDS_FILE, { pids: [] as TrackedPid[] });
    return {
      dir,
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
    return { entries, scopeTree: m.scope_tree ?? null };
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

function recoveryFailed(dir: string, detail: string): GantryUserError {
  return new GantryUserError(
    "GXT_CAGE_RECOVERY_FAILED",
    `cage: could not restore the interrupted session (${detail}). Recovery journal retained at ${dir}.`,
    "Resolve the filesystem error and retry recovery.",
    2,
  );
}

/** Reestablish the recorded config before any code opens its working-tree path. */
function restoreJournalConfig(root: string, dir: string, baseline: CageSnapshot): Effect.Effect<void, Refusal, FsService> {
  const file = path.join(root, ".cage.yaml");
  const config = baseline.entries.get(file);
  const restore = Effect.scoped(
    Effect.gen(function* () {
      const target = yield* pinnedCageParent(file, false);
      if (!config) return yield* (yield* FsService).remove(target);
      if (config.type === "symlink" && config.linkTarget !== null) return yield* restoreSymlinkEffect(target, config.linkTarget);
      if (config.bytes) return yield* restoreFileEffect(target, config, config.bytes);
      return yield* Effect.fail(corrupt(dir, "missing baseline for .cage.yaml"));
    }),
  );
  // eslint-disable-next-line no-restricted-syntax -- refusal-ok: a corrupt journal stays that refusal; a file-system failure is the recovery refusal, as the catch was
  return Effect.catch(restore, (err) => Effect.fail(isRefusal(err) ? err : recoveryFailed(dir, `.cage.yaml: ${errorMessage(err)}`)));
}

/**
 * Recover from a journal left by a session that did not shut down. Null when there is no journal. Fails closed (exit 2)
 * when the journal is corrupt or the previous wrapper is still running.
 */
export function recoverCageJournalEffect(root: string, dir: string, snap: CageSnapshotOptions): Journaled<CageRecovery | null> {
  return Effect.gen(function* () {
    const m = yield* readManifest(dir, root);
    if (!m) return null;
    if (yield* isTrackedAlive(m.wrapper)) {
      return yield* Effect.fail(new GantryUserError(
        "GXT_CAGE_SESSION_ACTIVE",
        `cage: another cage session (pid ${String(m.wrapper.pid)}, started ${m.started_at}) is still running in ${root}; refusing to start a second one`,
        "Finish or stop the other session first.",
        2,
      ));
    }
    const baseline = yield* loadBaseline(dir, m);
    const orphansKilled = yield* killOrphans(dir);
    yield* restoreJournalConfig(root, dir, baseline);
    const plan = yield* syncStep(() => {
      const law = buildCagePlan(root, { overrides: m.overrides, lockDeps: m.lock_deps === true, allowOnly: m.allow_only });
      if (m.scope_tree && law.scope) addCageScopeEntries(law, baseline.entries, listCageScopeTree(root, m.scope_tree));
      for (const rel of m.scope_deleted ?? []) baseline.entries.delete(path.join(root, rel));
      return law;
    });
    const current = yield* takeCageSnapshotEffect(plan, { ...snap, keepBytes: false, scopeBaselineTree: m.scope_tree });
    const restored = yield* resolveCageChangesEffect(yield* diffCageSnapshotsEffect(baseline, current), { reportOnly: false });
    const failed = restored.filter((change) => change.outcome === "revert_failed" || change.outcome === "detect_only");
    if (failed.length) return yield* Effect.fail(recoveryFailed(dir, failed.map((change) => `${change.rel}: ${change.errorCode ?? change.outcome}`).join(", ")));
    yield* (yield* FsService).remove(dir, { recursive: true });
    return { journalDir: dir, previousPid: m.wrapper.pid, startedAt: m.started_at, restored, orphansKilled };
  });
}

// The sync forms stay for cage-watch-run and the tests until S4.3 ports them (as S3.7a kept the loaders' sync names).

export function resolveCageJournalDir(root: string): string {
  return runBridgeSync(resolveCageJournalDirEffect(root), bridgePlatform());
}

export function writeCageJournal(
  dir: string,
  root: string,
  baseline: CageSnapshot,
  overrides: readonly string[],
  opts: { lockDeps?: boolean; allowOnly?: readonly string[] } = {},
): CageJournalHandle {
  const journal = runBridgeSync(writeCageJournalEffect(dir, root, baseline, overrides, opts), bridgePlatform());
  return {
    dir,
    refreshPids: (childPid) => runBridgeSync(journal.refreshPids(childPid), bridgePlatform()),
    replaceBaseline: (next) => runBridgeSync(journal.replaceBaseline(next), bridgePlatform()),
    dispose: () => runBridgeSync(journal.dispose, bridgePlatform()),
  };
}

export function recoverCageJournal(root: string, dir: string, snap: CageSnapshotOptions): CageRecovery | null {
  return runBridgeSync(recoverCageJournalEffect(root, dir, snap), bridgePlatform());
}
