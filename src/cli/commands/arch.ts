import { CLI_NAME, REL_ARCHITECTURE_CREDENTIALS_DIR } from "#core/constants.js";
import { Effect } from "effect";
import { EXIT_CODE } from "#core/exit-codes.js";
import type { FsError, FsService, GitService } from "#git/services.js";
import type { Refusal } from "#core/refusal.js";
import { reportUserFacingError } from "../output/errors.js";
import { logError, logInfo, setExitCode, writeStdout } from "../output/cli-io.js";
import { type CommandEffect, emitCliJson, reportedBy, repoRootAtBoundary, runCommandEffect } from "../output/command-boundary.js";
import { fetchExternalArchitecture } from "#missions/arch/external/architecture-fetch.js";
import { loadWorkspaceEffect } from "#missions/workspace.js";
import {
  formatArchCheckHuman,
  ratchetArchBaseline,
  type RatchetResult,
  loadTargetArchitecture,
  runArchCheck,
  walkPerimeterFiles,
} from "#missions/arch/target-architecture.js";
import {
  loadArchitecturePointer,
  summarizeArchitecturePointer,
} from "#missions/arch/external/architecture-pointer.js";
import {
  listArchitectureCredentialSlots,
  loadArchitectureCredential,
  parseArchitectureCredentialKind,
  parseCredentialValuesFromStdin,
  readStdinCredentialPayload,
  removeArchitectureCredential,
  validateCredentialSlot,
  writeArchitectureCredential,
} from "#missions/arch/external/architecture-credential.js";

export interface ArchOptions {
  cwd?: string;
}

export interface ArchCredSetOptions extends ArchOptions {
  slot: string;
  kind: string;
}

export interface ArchCredUnsetOptions extends ArchOptions {
  slot: string;
}

export interface ArchCredStatusOptions extends ArchOptions {
  slot?: string;
}

export interface ArchFetchOptions extends ArchOptions {
  json?: boolean;
}

export interface ArchCheckOptions extends ArchOptions {
  json?: boolean;
  files?: string[];
  /** Write ARCH_BASELINE.json from the current counts (whole-tree runs only); lower-only unless allowRaise. */
  ratchet?: boolean;
  allowRaise?: boolean;
}

const usageError = (e: unknown): void => reportUserFacingError(e, EXIT_CODE.USAGE);

/** Repo root plus optional credential-slot validation shared by the cred subcommands; null once the failure is told. */
const credCommandRoot = (cwd?: string, slot?: string): Effect.Effect<string | null, never, GitService | FsService> =>
  Effect.gen(function* () {
    const repoRoot = yield* repoRootAtBoundary(cwd);
    if (repoRoot === null || slot === undefined) return repoRoot;
    return yield* reportedBy(Effect.as(validateCredentialSlot(slot), repoRoot), usageError);
  });

export const runArchPointer = (options: ArchOptions = {}): CommandEffect =>
  runCommandEffect(
    { exitCode: EXIT_CODE.USAGE },
    Effect.gen(function* () {
      const repoRoot = yield* repoRootAtBoundary(options.cwd);
      if (repoRoot === null) return;
      logInfo(summarizeArchitecturePointer(yield* loadArchitecturePointer(repoRoot)));
    }),
  );

export const runArchCredSet = (options: ArchCredSetOptions): CommandEffect =>
  runCommandEffect(
    { exitCode: EXIT_CODE.USAGE },
    Effect.gen(function* () {
      const kind = yield* parseArchitectureCredentialKind(options.kind);
      const repoRoot = yield* credCommandRoot(options.cwd, options.slot);
      if (repoRoot === null) return;
      const values = yield* parseCredentialValuesFromStdin(kind, yield* readStdinCredentialPayload());
      yield* writeArchitectureCredential(repoRoot, options.slot, kind, values);
      logInfo(`gantry arch cred: stored slot=${options.slot} kind=${kind}`);
    }),
  );

export const runArchCredUnset = (options: ArchCredUnsetOptions): CommandEffect =>
  runCommandEffect(
    {},
    Effect.gen(function* () {
      const repoRoot = yield* credCommandRoot(options.cwd, options.slot);
      if (repoRoot === null) return;
      if (yield* removeArchitectureCredential(repoRoot, options.slot)) {
        logInfo(`gantry arch cred: removed slot=${options.slot}`);
        return;
      }
      logError(`gantry arch cred: slot ${options.slot} not found`);
      setExitCode(EXIT_CODE.USAGE);
    }),
  );

export const runArchCredStatus = (options: ArchCredStatusOptions = {}): CommandEffect =>
  runCommandEffect(
    {},
    Effect.gen(function* () {
      const repoRoot = yield* credCommandRoot(options.cwd, options.slot);
      if (repoRoot !== null) yield* logCredentialStatus(repoRoot, options.slot);
    }),
  );

export const runArchFetch = (options: ArchFetchOptions = {}): CommandEffect =>
  runCommandEffect(
    { exitCode: EXIT_CODE.USAGE },
    Effect.gen(function* () {
      const repoRoot = yield* repoRootAtBoundary(options.cwd);
      if (repoRoot === null) return;
      const result = yield* fetchExternalArchitecture({ repoRoot });
      if (options.json) {
        writeStdout(JSON.stringify(result, null, 2));
      } else if (result.status === "fetched" && result.body !== undefined) {
        process.stdout.write(result.body);
        if (!result.body.endsWith("\n")) process.stdout.write("\n");
      } else {
        logInfo(result.message);
      }
      if (result.status === "fallback") setExitCode(EXIT_CODE.FAILURE);
    }),
  );

export const runArchCheckCommand = (options: ArchCheckOptions = {}): CommandEffect =>
  runCommandEffect(
    { exitCode: EXIT_CODE.USAGE },
    Effect.gen(function* () {
      const repoRoot = yield* repoRootAtBoundary(options.cwd);
      if (repoRoot === null) return;
      const wholeTree = !options.files?.length;
      const files = wholeTree ? yield* Effect.flatMap(loadTargetArchitecture(repoRoot), (spec) => walkPerimeterFiles(repoRoot, spec)) : (options.files ?? []);
      if (files.length === 0) {
        logError(`gantry arch check: no files under scan_roots`);
        setExitCode(EXIT_CODE.USAGE);
        return;
      }
      const { manifest } = yield* loadWorkspaceEffect();
      const skill = manifest.skills.gantry ?? Object.values(manifest.skills)[0];
      const result = yield* runArchCheck(repoRoot, files, { manifestTmvcRoots: skill?.tmvc_roots, wholeTree });
      let ratchet: RatchetResult | null = null;
      if (options.ratchet) {
        if (!wholeTree) {
          logError(`gantry arch check: --ratchet needs a whole-tree run (no file arguments)`);
          setExitCode(EXIT_CODE.USAGE);
          return;
        }
        ratchet = yield* Effect.flatMap(loadTargetArchitecture(repoRoot), (spec) => ratchetArchBaseline(spec, repoRoot, files, options.allowRaise === true));
      }
      if (options.json) {
        emitCliJson({ schema_version: 1, ok: result.ok, violations: result.violations, ...(ratchet ? { ratchet: { written: ratchet.written, raised: ratchet.raised, layers: ratchet.layers } } : {}) });
      } else {
        logInfo(formatArchCheckHuman(result));
        if (ratchet) logInfo(formatRatchetHuman(ratchet));
      }
      if (!result.ok || (ratchet && !ratchet.written)) setExitCode(EXIT_CODE.FAILURE);
    }),
  );

function formatRatchetHuman(r: RatchetResult): string {
  if (!r.written) {
    return `gantry arch check: ratchet refused, counts rose in ${r.raised.join(", ")} (raise the budget in a Planner mission with --allow-raise)`;
  }
  const rows = Object.entries(r.layers).map(([id, c]) => `${id} ${String(c.files)}/${String(c.lines)}/${String(c.exports)}`);
  return `gantry arch check: ratchet wrote ARCH_BASELINE.json (${rows.join(", ")})${r.raised.length > 0 ? `; raised: ${r.raised.join(", ")}` : ""}`;
}

const logCredentialStatus = (repoRoot: string, slot?: string): Effect.Effect<void, FsError | Refusal, FsService> =>
  Effect.gen(function* () {
    if (slot) {
      const record = yield* loadArchitectureCredential(repoRoot, slot);
      if (!record) {
        logInfo(`${CLI_NAME} arch cred: slot ${slot} not stored`);
        return;
      }
      logInfo(`${CLI_NAME} arch cred: slot=${record.slot} kind=${record.kind} stored_at=${record.stored_at}`);
      return;
    }
    const slots = yield* listArchitectureCredentialSlots(repoRoot);
    if (slots.length === 0) {
      logInfo(`${CLI_NAME} arch cred: no slots stored under ${REL_ARCHITECTURE_CREDENTIALS_DIR}`);
      return;
    }
    for (const s of slots) {
      const record = yield* loadArchitectureCredential(repoRoot, s);
      if (!record) continue;
      logInfo(`  - ${record.slot} (${record.kind}, ${record.stored_at})`);
    }
  });
