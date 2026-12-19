import { CLI_NAME, REL_ARCHITECTURE_CREDENTIALS_DIR } from "#core/constants.js";
import { Effect } from "effect";
import { EXIT_CODE } from "#core/exit-codes.js";
import { runBridgePromise, runBridgeSync } from "#core/run-bridge.js";
import { bridgePlatform } from "#git/bridge-platform.js";
import { PlatformLive } from "#git/platform.js";
import { reportUserFacingError } from "../output/errors.js";
import { logError, logInfo, setExitCode, writeStdout } from "../output/cli-io.js";
import {
  emitCliJson,
  resolveRepoRootAtBoundary,
  runUserCommand,
  runUserCommandAsync,
} from "../output/command-boundary.js";
import { fetchExternalArchitecture } from "#missions/arch/external/architecture-fetch.js";
import { loadWorkspace } from "#missions/workspace.js";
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
  parseCredentialValuesFromStdin,
  readStdinCredentialPayload,
  removeArchitectureCredential,
  validateCredentialSlot,
  writeArchitectureCredential,
  type ArchitectureCredentialKind,
} from "#missions/arch/external/architecture-credential.js";

export interface ArchOptions {
  cwd?: string;
}

export interface ArchCredSetOptions extends ArchOptions {
  slot: string;
  kind: ArchitectureCredentialKind;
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

/** Repo root plus optional credential-slot validation shared by the cred subcommands. */
function resolveCredCommandRoot(cwd?: string, slot?: string): string | null {
  const repoRoot = resolveRepoRootAtBoundary(cwd);
  if (repoRoot === null) return null;
  if (slot !== undefined) {
    try {
      runBridgeSync(validateCredentialSlot(slot), bridgePlatform());
    } catch (e) {
      reportUserFacingError(e, EXIT_CODE.USAGE);
      return null;
    }
  }
  return repoRoot;
}

export function runArchPointer(options: ArchOptions = {}): void {
  const repoRoot = resolveRepoRootAtBoundary(options.cwd);
  if (repoRoot === null) return;
  runUserCommand({ exitCode: EXIT_CODE.USAGE }, () => {
    const pointer = runBridgeSync(loadArchitecturePointer(repoRoot), bridgePlatform());
    logInfo(summarizeArchitecturePointer(pointer));
  });
}

export async function runArchCredSet(options: ArchCredSetOptions): Promise<void> {
  const repoRoot = resolveCredCommandRoot(options.cwd, options.slot);
  if (repoRoot === null) return;

  await runUserCommandAsync({ exitCode: EXIT_CODE.USAGE }, async () => {
    await runBridgePromise(
      Effect.gen(function* () {
        const values = yield* parseCredentialValuesFromStdin(options.kind, yield* readStdinCredentialPayload());
        yield* writeArchitectureCredential(repoRoot, options.slot, options.kind, values);
      }),
      PlatformLive,
    );
    logInfo(`gantry arch cred: stored slot=${options.slot} kind=${options.kind}`);
  });
}

export function runArchCredUnset(options: ArchCredUnsetOptions): void {
  const repoRoot = resolveCredCommandRoot(options.cwd, options.slot);
  if (repoRoot === null) return;
  if (!runBridgeSync(removeArchitectureCredential(repoRoot, options.slot), bridgePlatform())) {
    logError(`gantry arch cred: slot ${options.slot} not found`);
    setExitCode(EXIT_CODE.USAGE);
    return;
  }
  logInfo(`gantry arch cred: removed slot=${options.slot}`);
}

export function runArchCredStatus(options: ArchCredStatusOptions = {}): void {
  const repoRoot = resolveCredCommandRoot(options.cwd, options.slot);
  if (repoRoot === null) return;
  logCredentialStatus(repoRoot, options.slot);
}

export async function runArchFetch(options: ArchFetchOptions = {}): Promise<void> {
  const repoRoot = resolveRepoRootAtBoundary(options.cwd);
  if (repoRoot === null) return;

  await runUserCommandAsync({ exitCode: EXIT_CODE.USAGE }, async () => {
    const result = await runBridgePromise(fetchExternalArchitecture({ repoRoot }), PlatformLive);
    if (options.json) {
      writeStdout(JSON.stringify(result, null, 2));
    } else if (result.status === "fetched" && result.body !== undefined) {
      process.stdout.write(result.body);
      if (!result.body.endsWith("\n")) process.stdout.write("\n");
    } else {
      logInfo(result.message);
    }
    if (result.status === "fallback") setExitCode(EXIT_CODE.FAILURE);
  });
}

export function runArchCheckCommand(options: ArchCheckOptions = {}): void {
  const repoRoot = resolveRepoRootAtBoundary(options.cwd);
  if (repoRoot === null) return;

  let files = options.files?.length ? options.files : [];
  const wholeTree = files.length === 0;
  if (wholeTree) {
    try {
      files = runBridgeSync(Effect.flatMap(loadTargetArchitecture(repoRoot), (spec) => walkPerimeterFiles(repoRoot, spec)), bridgePlatform());
    } catch (e) {
      reportUserFacingError(e, EXIT_CODE.USAGE);
      return;
    }
    if (files.length === 0) {
      logError(`gantry arch check: no files under scan_roots`);
      setExitCode(EXIT_CODE.USAGE);
      return;
    }
  }

  runUserCommand({ exitCode: EXIT_CODE.USAGE }, () => {
    const { manifest } = loadWorkspace();
    const skill = manifest.skills.gantry ?? Object.values(manifest.skills)[0];
    const manifestTmvcRoots = skill?.tmvc_roots;
    const result = runBridgeSync(runArchCheck(repoRoot, files, { manifestTmvcRoots, wholeTree }), bridgePlatform());
    let ratchet: RatchetResult | null = null;
    if (options.ratchet) {
      if (!wholeTree) {
        logError(`gantry arch check: --ratchet needs a whole-tree run (no file arguments)`);
        setExitCode(EXIT_CODE.USAGE);
        return;
      }
      ratchet = runBridgeSync(Effect.flatMap(loadTargetArchitecture(repoRoot), (spec) => ratchetArchBaseline(spec, repoRoot, files, options.allowRaise === true)), bridgePlatform());
    }
    if (options.json) {
      emitCliJson({ schema_version: 1, ok: result.ok, violations: result.violations, ...(ratchet ? { ratchet: { written: ratchet.written, raised: ratchet.raised, layers: ratchet.layers } } : {}) });
    } else {
      logInfo(formatArchCheckHuman(result));
      if (ratchet) logInfo(formatRatchetHuman(ratchet));
    }
    if (!result.ok || (ratchet && !ratchet.written)) setExitCode(EXIT_CODE.FAILURE);
  });
}

function formatRatchetHuman(r: RatchetResult): string {
  if (!r.written) {
    return `gantry arch check: ratchet refused, counts rose in ${r.raised.join(", ")} (raise the budget in a Planner mission with --allow-raise)`;
  }
  const rows = Object.entries(r.layers).map(([id, c]) => `${id} ${String(c.files)}/${String(c.lines)}/${String(c.exports)}`);
  return `gantry arch check: ratchet wrote ARCH_BASELINE.json (${rows.join(", ")})${r.raised.length > 0 ? `; raised: ${r.raised.join(", ")}` : ""}`;
}

function logCredentialStatus(repoRoot: string, slot?: string): void {
  if (slot) {
    const record = runBridgeSync(loadArchitectureCredential(repoRoot, slot), bridgePlatform());
    if (!record) {
      logInfo(`${CLI_NAME} arch cred: slot ${slot} not stored`);
      return;
    }
    logInfo(`${CLI_NAME} arch cred: slot=${record.slot} kind=${record.kind} stored_at=${record.stored_at}`);
    return;
  }
  const slots = runBridgeSync(listArchitectureCredentialSlots(repoRoot), bridgePlatform());
  if (slots.length === 0) {
    logInfo(`${CLI_NAME} arch cred: no slots stored under ${REL_ARCHITECTURE_CREDENTIALS_DIR}`);
    return;
  }
  for (const s of slots) {
    const record = runBridgeSync(loadArchitectureCredential(repoRoot, s), bridgePlatform());
    if (!record) continue;
    logInfo(`  - ${record.slot} (${record.kind}, ${record.stored_at})`);
  }
}
