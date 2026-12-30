import { sha256Hex } from "#core/canonical-json.js";
import { Effect } from "effect";
import path from "node:path";
import { toPosixRel } from "#core/posix-path.js";
import { GXT_ERROR } from "#core/error-codes.js";
import { refusal, type Refusal } from "#core/refusal.js";
import { type FileInfo, type FsError, FsService } from "#git/services.js";
import { cageReadsNoFollow, pinnedCageDirectory, pinnedCageParent } from "./cage-write-path.js";
import { judgePath } from "#core/path-law.js";
import { newTo } from "#core/path-glob.js";
import { CAGE_SCAN_SKIP_DIRS, cageRuleSource, classifyCagePath, classifyKnowing, type CagePathRule, type CagePlan, type CageRuleId, type CageRuleMode } from "./cage-rules.js";
import { assertCageScopeGitRoot, cageScopeIndex, cageScopeOmitted, captureCageScopeTree, readCageScopeBlob, type CageScopeFile, type CageScopeIo } from "./cage-scope.js";

/** Baseline caps so an oversized or hostile protected set cannot stall the session. */
export const CAGE_MAX_TARGETS = 5000;
export const CAGE_MAX_SCAN_BYTES = 64 * 1024 * 1024;

export interface CageEntry {
  abs: string;
  /** POSIX path relative to the cage root (may start with `../` for a linked worktree git dir). */
  rel: string;
  rule: CageRuleId;
  mode: CageRuleMode;
  /** A revert rule downgraded to report by `--allow-override`. */
  overridden: boolean;
  type: "file" | "symlink";
  sha256: string;
  size: number;
  fileMode: number;
  /** Baseline bytes for revert; null for report-mode entries and for hash-only snapshots (`keepBytes: false`). */
  bytes: Buffer | null;
  linkTarget: string | null;
  /**
   * Out-of-scope entries (cage scope): the git blob holding the baseline, read back on restore. Such entries
   * compare by blob id; `sha256` is filled in only for changed ones (empty until then).
   */
  git?: { root: string; oid: string };
}

export interface CageSnapshot {
  entries: Map<string, CageEntry>;
  /** The scope tree the out-of-scope entries came from; null without a scope. */
  scopeTree: string | null;
  /** What git left out of the scope tree (cageScopeOmitted): never taken for new files. */
  omitted: string[];
  /** Protected files and folders that were there but could not be read: what shows up there later is not new. */
  unreadable: string[];
  /** Path targets that were surely not there, also in a folder that cannot be listed: what shows up there later is new. A journal does not keep them. */
  absent?: string[];
  /** Fails when git could not list the scope: only the rule-held entries are in this snapshot (never in a baseline). */
  scopeFailure: Effect.Effect<void, Refusal | FsError>;
  /** Baseline with `--allow-new`: the rule of a file added since. It knows every name at the start, also one the watch let go. */
  classify?: (rel: string) => CagePathRule | null;
}

export interface CageSnapshotOptions {
  /** Keep file bytes in memory so the snapshot can restore them. */
  keepBytes: boolean;
  maxFileBytes: number;
  maxTotalBytes: number;
  /** Baseline only, also one that just reports: abort when the protected set exceeds these caps (counts are reported). */
  limits?: { maxTargets: number; maxScanBytes: number };
  /** Temporary index for the scope tree, kept for the session so each snapshot only hashes what changed. */
  scopeIndex?: string;
  /** Over this size the cage's object store is emptied to the baseline. What `cage watch` accepts has its bytes in the journal. */
  scopeMaxKib?: number;
  /** Journal baseline for trusted scope paths that may now be ignored. */
  scopeBaselineTree?: string;
}

export interface CageChange {
  abs: string;
  rel: string;
  kind: "added" | "modified" | "deleted";
  rule: CageRuleId;
  mode: CageRuleMode;
  overridden: boolean;
  before: CageEntry | null;
  after: CageEntry | null;
}

interface CaptureContext {
  plan: CagePlan;
  opts: CageSnapshotOptions;
  budget: number;
  entries: Map<string, CageEntry>;
  unreadable: string[];
  absent: string[];
  /** Files and bytes in the protected set, counted against `opts.limits`. */
  scanned: { files: number; bytes: number; over: boolean; seen: Set<string> };
  /**
   * Baseline only (`keepBytes`): revert-rule files the snapshot could not hold. A file over the per-file
   * cap, or a set over the total budget, fails closed after the scan so the error can list everything.
   */
  caps: { tooLarge: { rel: string; size: number }[]; wantedBytes: number };
}

/** Past a cap, keep counting sizes (lstat only, no hashing) so the error can state the full totals. */
function countScan(abs: string, st: FileInfo, ctx: CaptureContext): boolean {
  const limits = ctx.opts.limits;
  if (!limits || ctx.scanned.seen.has(abs)) return ctx.scanned.over;
  ctx.scanned.seen.add(abs);
  ctx.scanned.files += 1;
  ctx.scanned.bytes += st.kind === "file" ? st.size : 0;
  if (ctx.scanned.files > limits.maxTargets || ctx.scanned.bytes > limits.maxScanBytes) ctx.scanned.over = true;
  return ctx.scanned.over;
}

type Snap<A> = Effect.Effect<A, FsError, FsService>;

/** A failed read leaves `abs` out of the snapshot; unless it is simply gone, the snapshot remembers that. */
const missed = (ctx: CaptureContext, abs: string) => (e: FsError): Effect.Effect<void> => Effect.sync(() => void (e._tag !== "NotFound" && ctx.unreadable.push(abs)));

/** What is at `abs` (not followed) and a symlink's target, under the pinned parent; null when nothing is there. */
function lstatPinned(abs: string): Snap<{ info: FileInfo; target: string | null } | null> {
  return Effect.scoped(
    Effect.gen(function* () {
      const fsys = yield* FsService;
      const pinned = yield* pinnedCageParent(abs, false);
      const info = yield* fsys.info(pinned);
      if (!info) return null;
      return { info, target: info.kind === "symlink" ? yield* fsys.readLink(pinned) : null };
    }),
  );
}

/** A regular file's size, permission bits and either its bytes or its streamed digest, through one pinned descriptor. */
export function readCagePinnedFile<A>(abs: string, use: (file: import("#git/services.js").RegularFile) => Snap<A>): Snap<A> {
  return Effect.scoped(
    Effect.gen(function* () {
      const pinned = yield* pinnedCageParent(abs, false);
      return yield* use(yield* (yield* FsService).openRegularScoped(pinned, { noFollow: cageReadsNoFollow() }));
    }),
  );
}

function readEntry(abs: string, rel: string, resolved: CagePathRule, ctx: CaptureContext): Snap<CageEntry | null> {
  return Effect.gen(function* () {
    const base = { abs, rel, rule: resolved.rule, mode: resolved.mode, overridden: resolved.overridden };
    const initial = yield* lstatPinned(abs);
    if (!initial) return null;
    if (countScan(abs, initial.info, ctx)) return null;
    if (initial.target !== null) {
      return { ...base, fileMode: initial.info.mode, type: "symlink", sha256: sha256Hex(`symlink\0${initial.target}`), size: 0, bytes: null, linkTarget: initial.target };
    }
    if (initial.info.kind !== "file") return null;
    return yield* readCagePinnedFile(abs, (file) =>
      Effect.gen(function* () {
        const { size } = file;
        const fileMode = file.mode;
        const keepBaseline = ctx.opts.keepBytes && resolved.mode === "revert";
        if (keepBaseline) {
          if (size > ctx.opts.maxFileBytes) ctx.caps.tooLarge.push({ rel, size });
          ctx.caps.wantedBytes += size;
        }
        if (!keepBaseline || size > ctx.opts.maxFileBytes || size > ctx.budget) {
          return { ...base, type: "file" as const, fileMode, sha256: yield* file.sha256, size, bytes: null, linkTarget: null };
        }
        const bytes = Buffer.from(yield* file.read);
        ctx.budget -= bytes.length;
        return { ...base, type: "file" as const, fileMode, sha256: sha256Hex(bytes), size: bytes.length, bytes, linkTarget: null };
      }),
    );
  });
}

/**
 * Capture one file under the rule the plan's law gives it (outside a scope, a report-mode path such as an unfrozen
 * lockfile is restored like everything else there). A target outside the root keeps its own rule: no root-relative
 * rule can name it.
 */
function captureEntry(abs: string, ctx: CaptureContext, outsideRoot: CagePathRule | null = null): Effect.Effect<void, never, FsService> {
  if (ctx.entries.has(abs)) return Effect.void;
  const rel = toPosixRel(ctx.plan.root, abs);
  const resolved = rel.startsWith("../") ? outsideRoot : classifyCagePath(ctx.plan, rel);
  if (!resolved) return Effect.void;
  return readEntry(abs, rel, resolved, ctx).pipe(
    Effect.map((entry) => void (entry && ctx.entries.set(abs, entry))),
    // eslint-disable-next-line no-restricted-syntax -- refusal-ok: vanished is not part of this snapshot; unreadable is remembered, so it is never taken for a new file
    Effect.catch(missed(ctx, abs)),
  );
}

/** What a directory holds. */
function listed(ctx: CaptureContext, absDir: string) {
  return Effect.flatMap(Effect.service(FsService), (fsys) => Effect.scoped(Effect.flatMap(pinnedCageDirectory(absDir, false), (pinned) => fsys.readDirectoryEntries(pinned)))).pipe(
    // eslint-disable-next-line no-restricted-syntax -- refusal-ok: a directory that cannot be listed adds nothing and is remembered as unreadable
    Effect.catch((e) => Effect.as(missed(ctx, absDir)(e), [])),
  );
}

/** Visit files and symlinks under `absDir` without following directory symlinks. */
function walkTree(ctx: CaptureContext, absDir: string, skipDirs: ReadonlySet<string> | null, visit: (abs: string) => Effect.Effect<void, never, FsService>): Effect.Effect<void, never, FsService> {
  return Effect.gen(function* () {
    for (const d of yield* listed(ctx, absDir)) {
      const child = path.join(absDir, d.name);
      if (d.kind === "directory") {
        if (!skipDirs?.has(d.name)) yield* walkTree(ctx, child, skipDirs, visit);
        continue;
      }
      if (d.kind === "file" || d.kind === "symlink") yield* visit(child);
    }
  });
}

/** One key for the names a rule takes for one: either Unicode form, upper or lower case (MSN-0545, MSN-0546). */
const oneName = (name: string): string => name.normalize("NFC").toLowerCase().toUpperCase();

/** A target as it is spelled on disk, on Linux in every spelling that is there. One the listing does not show, as in a folder without read permission, keeps the rule's spelling. */
function spelled(ctx: CaptureContext, abs: string): Effect.Effect<string[], never, FsService> {
  const rel = toPosixRel(ctx.plan.root, abs);
  if (rel.startsWith("../")) return Effect.succeed([abs]);
  const names = (all: string[], part: string): string[] => ((same) => (same.length > 0 ? same : [part]))(all.filter((name) => oneName(name) === oneName(part)));
  return Effect.reduce(rel.split("/"), () => [ctx.plan.root], (dirs, part) =>
    Effect.map(Effect.forEach(dirs, (dir) => Effect.map(listed(ctx, dir), (all) => names(all.map((d) => d.name), part).map((name) => path.join(dir, name)))), (found) => found.flat()),
  );
}

function captureTarget(abs: string, rule: CageRuleId, mode: CageRuleMode, ctx: CaptureContext): Effect.Effect<void, never, FsService> {
  return Effect.gen(function* () {
    // eslint-disable-next-line no-restricted-syntax -- refusal-ok: a target that cannot be read is not captured, and is remembered as unreadable
    const st = yield* Effect.catch(lstatPinned(abs), (e) => Effect.as(missed(ctx, abs)(e), undefined));
    if (st === null) ctx.absent.push(abs);
    if (!st) return;
    const outsideRoot: CagePathRule = { rule, source: cageRuleSource(rule), mode, overridden: false };
    if (st.info.kind === "directory") return yield* walkTree(ctx, abs, null, (child) => captureEntry(child, ctx, outsideRoot));
    yield* captureEntry(abs, ctx, outsideRoot);
  });
}

/** Whole-tree scan: a file a rule covers (a basename rule, a `.cage.yaml` glob, a path target) is captured. */
function captureScanned(abs: string, ctx: CaptureContext, rulesOnly: CagePlan["law"]): Effect.Effect<void, never, FsService> {
  if (judgePath(rulesOnly, toPosixRel(ctx.plan.root, abs)) === null) return Effect.void;
  return captureEntry(abs, ctx);
}

function limitsError(ctx: CaptureContext): Refusal {
  const l = ctx.opts.limits!;
  const mib = (n: number): string => (n / (1024 * 1024)).toFixed(1);
  return refusal(
    GXT_ERROR.CAGE_LIMITS_EXCEEDED,
    `cage: protected set too large: ${String(ctx.scanned.files)} file(s), ${mib(ctx.scanned.bytes)} MiB (limits ${String(l.maxTargets)} files, ${mib(l.maxScanBytes)} MiB); the command was not run`,
    { hint: "Narrow broad .cage.yaml or manifest forbidden_zones entries.", exitCode: 2 },
  );
}

function fileTooLargeError(ctx: CaptureContext): Refusal {
  const list = ctx.caps.tooLarge
    .sort((a, b) => a.rel.localeCompare(b.rel))
    .map((f) => `${f.rel} (${String(f.size)} bytes)`)
    .join(", ");
  return refusal(
    GXT_ERROR.CAGE_FILE_TOO_LARGE,
    `cage: ${String(ctx.caps.tooLarge.length)} protected file(s) exceed the ${String(ctx.opts.maxFileBytes)}-byte per-file snapshot cap and could not be restored: ${list}; the command was not run`,
    { hint: "Raise --max-file-bytes, or pass --allow-override <path> to report that path instead of restoring it (announced in every report).", exitCode: 2 },
  );
}

function budgetError(ctx: CaptureContext): Refusal {
  return refusal(
    GXT_ERROR.CAGE_SNAPSHOT_BUDGET_EXCEEDED,
    `cage: protected files total ${String(ctx.caps.wantedBytes)} bytes, over the ${String(ctx.opts.maxTotalBytes)}-byte in-memory snapshot budget; the command was not run`,
    { hint: "Narrow broad .cage.yaml or manifest forbidden_zones entries, or pass --allow-override <path> for paths that may be reported instead of restored.", exitCode: 2 },
  );
}

/**
 * Capture the protected set. With `keepBytes` (the baseline) every revert-rule file must fit the per-file
 * cap and the total budget, or the snapshot could not restore it: cage then fails closed before the
 * command runs (exit 2), the same shape as the scan caps (ADR-0048 decision 2, amended by MSN-0254).
 * Later snapshots (`keepBytes: false`) only hash, so caps never apply to them.
 */
/**
 * Add an `out_of_scope` entry for every file of a scope tree that lies outside the scope and that no other rule
 * already holds. No bytes: the blob in the object store is the baseline. On macOS both Unicode forms of a name, and
 * upper and lower case, are one file, which git may list otherwise than the scan: it is held once, by its rule (MSN-0545).
 */
function addCageScopeEntries(plan: CagePlan, entries: Map<string, CageEntry>, files: readonly CageScopeFile[]): void {
  const held = new Set(process.platform === "darwin" ? [...entries.keys()].map(oneName) : []);
  for (const f of files) {
    const abs = path.join(plan.root, ...f.rel.split("/"));
    if (entries.has(abs) || (held.has(oneName(abs)) && judgePath({ ...plan.law, areas: [] }, f.rel) !== null)) continue;
    const resolved = judgePath({ ...plan.law, rules: [] }, f.rel, plan.overrides);
    if (!resolved) continue;
    entries.set(abs, {
      abs,
      rel: f.rel,
      rule: resolved.rule as CageRuleId,
      mode: resolved.effect === "deny" ? "revert" : "report",
      overridden: resolved.overridden,
      type: f.type,
      sha256: f.raw?.sha256 ?? "",
      size: f.raw?.size ?? 0,
      fileMode: f.fileMode,
      bytes: null,
      linkTarget: f.raw?.linkTarget ?? null,
      git: { root: plan.root, oid: f.oid },
    });
  }
}

function captureScope(plan: CagePlan, opts: CageSnapshotOptions, entries: Map<string, CageEntry>): Effect.Effect<{ tree: string; omitted: string[]; names: string[] }, Refusal | FsError, CageScopeIo> {
  return Effect.scoped(
    Effect.gen(function* () {
      if (opts.keepBytes) yield* assertCageScopeGitRoot(plan.root);
      const index = opts.scopeIndex ?? (yield* cageScopeIndex(plan.root));
      const { tree, files } = yield* captureCageScopeTree(plan.root, index, {
        persist: opts.keepBytes,
        maxKib: opts.scopeMaxKib ?? 256 * 1024,
        ...(opts.scopeBaselineTree ? { baselineTree: opts.scopeBaselineTree } : {}),
      });
      addCageScopeEntries(plan, entries, files);
      return { tree, omitted: opts.keepBytes ? yield* cageScopeOmitted(plan.root, index) : [], names: files.map((f) => f.rel) };
    }),
  );
}

/** The `classify` of a baseline: `names` are the scope's files, `entries` what the rules hold. */
const classifyAdded = (plan: CagePlan, entries: ReadonlyMap<string, CageEntry>, names: readonly string[]): ((rel: string) => CagePathRule | null) =>
  classifyKnowing(plan, newTo([...[...entries.values()].map((e) => e.rel), ...names]));

/** Give a baseline read from a journal the files of its scope tree, and with `--allow-new` their names. */
export function addScopeBaseline(plan: CagePlan, baseline: CageSnapshot, files: readonly CageScopeFile[]): void {
  addCageScopeEntries(plan, baseline.entries, files);
  if (plan.scope?.allowNew) baseline.classify = classifyAdded(plan, baseline.entries, files.map((f) => f.rel));
}

export function takeCageSnapshotEffect(plan: CagePlan, opts: CageSnapshotOptions): Effect.Effect<CageSnapshot, Refusal | FsError, CageScopeIo> {
  return Effect.gen(function* () {
    const ctx: CaptureContext = {
      plan,
      opts,
      budget: opts.maxTotalBytes,
      entries: new Map(),
      unreadable: [],
      absent: [],
      scanned: { files: 0, bytes: 0, over: false, seen: new Set() },
      caps: { tooLarge: [], wantedBytes: 0 },
    };
    for (const target of plan.targets) for (const abs of yield* spelled(ctx, target.abs)) yield* captureTarget(abs, target.rule, target.mode, ctx);
    // Areas decide out-of-scope files below (blob ids, no bytes); the scan only captures what a rule covers.
    const rulesOnly = { ...plan.law, areas: [] };
    yield* walkTree(ctx, plan.root, CAGE_SCAN_SKIP_DIRS, (abs) => captureScanned(abs, ctx, rulesOnly));
    if (ctx.scanned.over) return yield* Effect.fail(limitsError(ctx));
    if (ctx.opts.keepBytes) {
      if (ctx.caps.tooLarge.length > 0) return yield* Effect.fail(fileTooLargeError(ctx));
      if (ctx.caps.wantedBytes > ctx.opts.maxTotalBytes) return yield* Effect.fail(budgetError(ctx));
    }
    // Last, so rule-held paths keep their in-memory entry; the scope covers everything else git would track.
    const step = plan.scope ? captureScope(plan, opts, ctx.entries) : Effect.succeed(null);
    let scopeFailure: Effect.Effect<void, Refusal | FsError> = Effect.void;
    // eslint-disable-next-line no-restricted-syntax -- refusal-ok: the baseline still fails; a later check restores what the rules hold and then fails with it
    const scope = opts.keepBytes || opts.scopeBaselineTree ? yield* step : yield* Effect.catch(step, (e) => Effect.sync(() => ((scopeFailure = Effect.fail(e)), null)));
    return { entries: ctx.entries, scopeTree: scope?.tree ?? null, omitted: scope?.omitted ?? [], unreadable: ctx.unreadable, absent: ctx.absent, scopeFailure, ...((opts.keepBytes || opts.limits) && plan.scope?.allowNew ? { classify: classifyAdded(plan, ctx.entries, scope?.names ?? []) } : {}) };
  });
}

function entryChanged(a: CageEntry, b: CageEntry): boolean {
  // mtime is ignored on purpose: a bare `touch` is not a mutation.
  const content = a.git && b.git ? a.git.oid !== b.git.oid : a.sha256 !== b.sha256;
  return content || a.type !== b.type || a.fileMode !== b.fileMode;
}

/** Fill in sha256 (and a symlink's target) for an out-of-scope entry, from its blob or, after, from disk. */
function hydrate(e: CageEntry | null, side: "before" | "after"): Effect.Effect<CageEntry | null, never, CageScopeIo> {
  if (!e?.git || e.sha256) return Effect.succeed(e);
  const git = e.git;
  const read: Effect.Effect<CageEntry, Refusal | FsError, CageScopeIo> =
    side === "after"
      ? e.type === "symlink"
        ? Effect.map(
            Effect.scoped(Effect.flatMap(pinnedCageParent(e.abs, false), (pinned) => Effect.flatMap(Effect.service(FsService), (fsys) => fsys.readLink(pinned)))),
            (target) => ({ ...e, sha256: sha256Hex(`symlink\0${target}`), linkTarget: target }),
          )
        : readCagePinnedFile(e.abs, (file) => Effect.map(file.read, (bytes) => ({ ...e, sha256: sha256Hex(bytes), size: bytes.length })))
      : Effect.map(readCageScopeBlob(git.root, e.rel, git.oid), (blob) => {
          if (e.type === "symlink") {
            const target = blob.toString("utf8");
            return { ...e, sha256: sha256Hex(`symlink\0${target}`), linkTarget: target };
          }
          return { ...e, sha256: sha256Hex(blob), size: blob.length };
        });
  // Gone or unreadable between snapshot and diff: the change is still reported, without a digest.
  // eslint-disable-next-line no-restricted-syntax -- refusal-ok: an unreadable side keeps the entry without a digest, as the catch-all did
  return Effect.catchCause(read, () => Effect.succeed(e));
}

const under = (roots: readonly string[], abs: string): boolean => roots.some((r) => abs === r || abs.startsWith(r + path.sep));
const surelyNew = (before: CageSnapshot, abs: string): boolean => !under(before.unreadable, abs) || under(before.absent ?? [], abs);

export function diffCageSnapshotsEffect(before: CageSnapshot, after: CageSnapshot): Effect.Effect<CageChange[], never, CageScopeIo> {
  return Effect.gen(function* () {
    // A check that could not list the scope says nothing about its files (scopeFailure).
    const listed = before.scopeTree === null || after.scopeTree !== null;
    const keys = new Set([...[...before.entries].filter(([, e]) => listed || !e.git).map(([abs]) => abs), ...after.entries.keys()]);
    const changes: CageChange[] = [];
    for (const abs of keys) {
      const b = before.entries.get(abs) ?? null;
      const a = after.entries.get(abs) ?? null;
      const kind = !b ? "added" : !a ? "deleted" : "modified";
      if (b && a && !entryChanged(b, a)) continue;
      const ref = (b ?? a)!;
      if (kind === "added" && ref.git && under(before.omitted, abs)) continue;
      // The cage removes only what it knows to be new: a file the baseline could not read is reported and left alone.
      const known = kind !== "added" || surelyNew(before, abs);
      const rule = kind === "added" && ref.rule === "out_of_scope" && before.classify ? before.classify(ref.rel) : ref;
      if (!rule) continue; // a new file in an --allow-new folder
      changes.push({
        abs,
        rel: ref.rel,
        kind,
        rule: rule.rule,
        mode: known ? rule.mode : "report",
        overridden: rule.overridden,
        before: yield* hydrate(b, "before"),
        after: yield* hydrate(a, "after"),
      });
    }
    return changes.sort((x, y) => x.rel.localeCompare(y.rel));
  });
}

