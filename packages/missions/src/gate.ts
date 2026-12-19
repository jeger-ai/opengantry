// MSN-0452 (#400 S3.3b): the gate runs `/bin/sh -c <command>` through ProcService, with no inherited repository location.
import path from "node:path";
import { Effect } from "effect";
import { withoutGitRepoEnv } from "#git/git-env.js";
import { ProcService } from "#git/services.js";
import type { GateSpec } from "#core/mission-types.js";

export const MAX_IO_BUFFER_BYTES = 20 * 1024 * 1024;

interface GateWorkDirOptions {
  cwd?: string;
}

/** Resolve working directory for gate/scan subprocess execution. */
export function resolveGateWorkDir(root: string, options: GateWorkDirOptions = {}): string {
  return options.cwd ? path.resolve(root, options.cwd) : root;
}

interface GateRunResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  combined: string;
}

/** The shell a gate command runs in, as node's `shell` option chose it: `/bin/sh -c`, or cmd.exe on Windows. */
export function gateShell(command: string): [string, string[]] {
  return process.platform === "win32" ? [process.env.ComSpec ?? "cmd.exe", ["/d", "/s", "/c", command]] : ["/bin/sh", ["-c", command]];
}

const decode = (b: Uint8Array): string => Buffer.from(b.buffer, b.byteOffset, b.byteLength).toString("utf8");

/** Run a gate to completion. A run that broke (an overflow, a signal) has exit code null, as spawnSync reported it. */
export function runGate(workingDirectory: string, spec: GateSpec): Effect.Effect<GateRunResult, never, ProcService> {
  const [shell, args] = gateShell(spec.command);
  return Effect.flatMap(Effect.service(ProcService), (proc) =>
    // A gate run from a linked worktree's hook must not inherit its GIT_DIR (MSN-0266); cwd locates the repo.
    proc.run(shell, args, { cwd: workingDirectory, maxBuffer: MAX_IO_BUFFER_BYTES, env: withoutGitRepoEnv() }),
  ).pipe(
    Effect.map((r) => ({ exitCode: r.status, stdout: decode(r.stdout), stderr: decode(r.stderr) })),
    // eslint-disable-next-line no-restricted-syntax -- refusal-ok: a broken gate run is a failed one with no exit code, as spawnSync's null status was in 4.x
    Effect.catchTag("ProcBroken", (e) => Effect.succeed({ exitCode: null, stdout: "", stderr: e.stderr })),
    Effect.map(({ exitCode, stdout, stderr }) => ({ exitCode, stdout, stderr, combined: `${stdout}\n${stderr}` })),
  );
}
