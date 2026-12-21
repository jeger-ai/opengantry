import { Effect } from "effect";
import { withCageReadFile } from "./cage-write-path.js";
import { runBridgeSync } from "#core/run-bridge.js";
import { bridgePlatform } from "#git/bridge-platform.js";
import { GitService, type ProcService } from "#git/services.js";
import { isRefusal, type Refusal } from "#core/refusal.js";
import { trustedCageGit, hostCageConfigCommitted } from "./cage-host-git.js";
import fs from "node:fs";
import path from "node:path";
import { parseDocument } from "yaml";
import { GantryUserError } from "#core/user-error.js";

/** Per-project cage config at the cage root. Additive only: it can protect more, never less. */
export const CAGE_CONFIG_FILE = ".cage.yaml";

export type CageConfigMode = "revert" | "report";

/** One `protect:` entry: a root-relative path (file or directory tree) or a glob over root-relative paths. */
export interface CageProtectEntry {
  kind: "path" | "glob";
  /** Normalized POSIX value: no leading `./`, no trailing `/`. */
  value: string;
  mode: CageConfigMode;
}

export interface CageConfig {
  present: boolean;
  entries: CageProtectEntry[];
  /** Top-level `mode:`; the default for entries without their own. Never applied to built-in rules. */
  defaultMode: CageConfigMode;
  /** Top-level `contest_limit:`; null when unset. 0 keeps restoring without ever halting the command. */
  contestLimit: number | null;
  /**
   * Top-level `dependencies:`. `revert` freezes dependencies: lockfiles and dependency manifests become
   * revert-rule paths. `report` (the default) leaves lockfiles report-only and manifests unprotected.
   */
  dependencies: CageConfigMode;
  /**
   * Top-level `allow_only:` globs; null when unset. Everything git would track outside them is protected
   * (the `out_of_scope` rule). A glob that matches a directory covers everything under it.
   */
  allowOnly: string[] | null;
}

export const EMPTY_CAGE_CONFIG: Omit<CageConfig, "present"> = {
  entries: [],
  defaultMode: "revert",
  contestLimit: null,
  dependencies: "report",
  allowOnly: null,
};

/** Keys that would loosen protection. Named in the error so authors know relaxation is a runtime flag. */
const SUBTRACTIVE_KEYS: ReadonlySet<string> = new Set([
  "relax",
  "exclude",
  "excludes",
  "allow",
  "allow_override",
  "allow_overrides",
  "ignore",
  "unprotect",
  "override",
  "overrides",
  "disable",
  "skip",
]);

const ENTRY_KEYS: ReadonlySet<string> = new Set(["path", "glob", "mode"]);
const TOP_LEVEL_KEYS: ReadonlySet<string> = new Set(["protect", "mode", "contest_limit", "dependencies", "allow_only"]);

function configError(message: string): GantryUserError {
  return new GantryUserError(
    "GXT_CAGE_CONFIG_INVALID",
    `cage: ${CAGE_CONFIG_FILE}: ${message}`,
    `${CAGE_CONFIG_FILE} is additive only (protect: entries). Relax a rule for one run with --allow-override <path>.`,
    2,
  );
}

function unknownKey(key: string, where: string): GantryUserError {
  if (SUBTRACTIVE_KEYS.has(key)) {
    return configError(`${where}: "${key}" would remove protection; subtractive keys are not allowed`);
  }
  return configError(`${where}: unknown key "${key}"`);
}

/** Root-relative POSIX path or glob; rejects absolute, `..`, and empty values. */
export function normalizeCageRelPath(raw: string): string | null {
  const norm = raw.trim().replace(/\\/g, "/").replace(/^(\.\/)+/, "").replace(/\/+$/, "");
  if (!norm || norm === "." || norm.startsWith("/") || /^[A-Za-z]:/.test(norm)) return null;
  if (norm.split("/").some((seg) => seg === ".." || seg === "." || seg === "")) return null;
  return norm;
}

function parseEntry(raw: unknown, index: number, defaultMode: CageConfigMode): CageProtectEntry {
  const where = `protect[${String(index)}]`;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw configError(`${where}: expected a mapping with path: or glob:`);
  }
  const obj = raw as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (!ENTRY_KEYS.has(key)) throw unknownKey(key, where);
  }
  const hasPath = "path" in obj;
  if (hasPath === "glob" in obj) throw configError(`${where}: set exactly one of path: or glob:`);
  const kind = hasPath ? "path" : "glob";
  const rawValue = obj[kind];
  const value = typeof rawValue === "string" ? normalizeCageRelPath(rawValue) : null;
  if (!value) throw configError(`${where}: ${kind} must be a root-relative path without ".." or a leading "/"`);
  const mode = parseMode(obj.mode, where) ?? defaultMode;
  return { kind, value, mode };
}

function parseMode(raw: unknown, where: string, key = "mode"): CageConfigMode | null {
  if (raw === undefined || raw === null) return null;
  if (raw !== "revert" && raw !== "report") throw configError(`${where}: ${key} must be revert or report`);
  return raw;
}

function parseContestLimit(raw: unknown): number | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 0) {
    throw configError("top level: contest_limit must be a non-negative integer (0 never halts the command)");
  }
  return raw;
}

function parseAllowOnly(raw: unknown): string[] | null {
  if (raw === undefined || raw === null) return null;
  if (!Array.isArray(raw) || raw.length === 0) {
    throw configError("top level: allow_only must be a non-empty list of globs");
  }
  return raw.map((g, i) => {
    const value = typeof g === "string" ? normalizeCageRelPath(g) : null;
    if (!value) throw configError(`allow_only[${String(i)}]: expected a root-relative glob without ".." or a leading "/"`);
    return value;
  });
}

/** Parse `.cage.yaml` text (working tree or a committed blob); malformed or subtractive input throws. */
export function parseCageConfigText(text: string): CageConfig {
  const doc = parseDocument(text, { uniqueKeys: true });
  if (doc.errors.length > 0) throw configError(`invalid YAML: ${doc.errors[0]!.message.split("\n")[0]!}`);
  let data: unknown;
  try {
    // No aliases: a protect list has no use for them, and they are the YAML expansion-bomb vector.
    data = doc.toJS({ maxAliasCount: 0 });
  } catch (err) {
    throw configError(`invalid YAML: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (data === null || data === undefined) return { present: true, ...EMPTY_CAGE_CONFIG };
  if (typeof data !== "object" || Array.isArray(data)) throw configError("expected a mapping with a protect: list");
  const obj = data as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (!TOP_LEVEL_KEYS.has(key)) throw unknownKey(key, "top level");
  }
  const protect = obj.protect ?? [];
  if (!Array.isArray(protect)) throw configError("protect: must be a list");
  const defaultMode = parseMode(obj.mode, "top level") ?? "revert";
  const contestLimit = parseContestLimit(obj.contest_limit);
  const dependencies = parseMode(obj.dependencies, "top level", "dependencies") ?? "report";
  const allowOnly = parseAllowOnly(obj.allow_only);
  const entries = protect.map((e, i) => parseEntry(e, i, defaultMode));
  return { present: true, entries, defaultMode, contestLimit, dependencies, allowOnly };
}

/**
 * Read `.cage.yaml` at the cage root. A missing file is the zero-config default; anything unreadable,
 * malformed or subtractive throws so cage fails closed before the wrapped command runs.
 */
export function loadCageConfigEffect(root: string): Effect.Effect<CageConfig, Refusal> {
  return Effect.suspend(() => {
    try {
      return Effect.succeed(loadCageConfig(root));
    } catch (e) {
      return isRefusal(e) ? Effect.fail(e) : Effect.die(e);
    }
  });
}

/** The config read itself: the pinned read stays on node:fs (MSN-0473, owner decision); a refusal throws. */
export function loadCageConfig(root: string): CageConfig {
  const file = path.join(root, CAGE_CONFIG_FILE);
  let text: string;
  try {
    text = withCageReadFile(file, fd => fs.readFileSync(fd, "utf8"));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return { present: false, ...EMPTY_CAGE_CONFIG };
    throw configError(`unreadable (${(err as NodeJS.ErrnoException).code ?? "ERROR"})`);
  }
  return parseCageConfigText(text);
}

/**
 * Whether `.cage.yaml` is on record: tracked and identical to `HEAD`. Null outside a git work tree.
 * Unreviewed rules can only protect more, so cage warns rather than refuses.
 */
export function cageConfigCommittedEffect(root: string): Effect.Effect<boolean | null, never, GitService | ProcService> {
  return Effect.gen(function* () {
    const host = trustedCageGit(root);
    if (host) {
      const contents = withCageReadFile(path.join(root, CAGE_CONFIG_FILE), (fd) => fs.readFileSync(fd));
      return yield* hostCageConfigCommitted(host, CAGE_CONFIG_FILE, contents);
    }
    const git = yield* GitService;
    // A git that cannot run reads as unknown, as a failed gitRun did.
    // eslint-disable-next-line no-restricted-syntax -- refusal-ok: a broken git run is "not known", never "committed"
    const run = (args: string[]) => git.run(root, args).pipe(Effect.catchTag("GitBroken", () => Effect.succeed(null)));
    const tracked = yield* run(["ls-files", "--", CAGE_CONFIG_FILE]);
    if (!tracked?.ok) return null;
    if (!tracked.stdout.trim()) return false;
    const status = yield* run(["status", "--porcelain", "--", CAGE_CONFIG_FILE]);
    return status?.ok ? status.stdout.trim() === "" : null;
  });
}

/** {@link cageConfigCommittedEffect} on this process's platform. */
export function cageConfigCommitted(root: string): boolean | null {
  return runBridgeSync(cageConfigCommittedEffect(root), bridgePlatform());
}

