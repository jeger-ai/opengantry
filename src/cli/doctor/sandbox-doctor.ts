import os from "node:os";
import path from "node:path";
import { Effect } from "effect";
import { FsService, type ProcService } from "#git/services.js";
import { collectHostFactsEffect, sandboxPrerequisite, type SandboxPrerequisite } from "#cage/sandbox-probe/host.js";
import type { DoctorLine } from "#missions/doctor/doctor-types.js";

/**
 * The Claude Code sandbox prerequisite in `gantry doctor` (MSN-0391, owner decision Q2). Reported only where Claude
 * settings turn the sandbox on (the repository's `.claude/settings*.json`, the user's `~/.claude/settings.json` or
 * the Linux managed settings), so a setup that does not use it sees nothing. Read-only: it
 * runs bwrap once to test the nested user namespace and changes no system setting.
 */

const SETTINGS = [".claude/settings.json", ".claude/settings.local.json"];
/** Claude Code's managed settings file on Linux. */
export const MANAGED_SETTINGS = "/etc/claude-code/managed-settings.json";

/**
 * The first Claude settings file with `sandbox.enabled: true`, or null: managed settings, then the repository's
 * files, then the user's. Named relative to the repository, as `~/…`, or by its absolute path.
 */
export function sandboxSettingsEnabled(root: string, home: string | null = process.env.HOME ?? os.homedir(), managed = MANAGED_SETTINGS): Effect.Effect<string | null, never, FsService> {
  const candidates: [string, string][] = [
    [managed, managed],
    ...SETTINGS.map((rel): [string, string] => [path.join(root, rel), rel]),
    ...(home ? [[path.join(home, ".claude", "settings.json"), "~/.claude/settings.json"] as [string, string]] : []),
  ];
  return Effect.gen(function* () {
    const fs = yield* FsService;
    for (const [file, label] of candidates) {
      // eslint-disable-next-line no-restricted-syntax -- refusal-ok: a settings file that is absent or unreadable does not enable the sandbox
      if (enablesSandbox(yield* Effect.orElseSucceed(fs.readText(file), () => ""))) return label;
    }
    return null;
  });
}

function enablesSandbox(text: string): boolean {
  try {
    return (JSON.parse(text) as { sandbox?: { enabled?: unknown } }).sandbox?.enabled === true;
  } catch {
    return false; // not JSON: not this file
  }
}

export function sandboxDoctorLines(enabledIn: string | null, prereq: SandboxPrerequisite | null, platform: NodeJS.Platform): DoctorLine[] {
  if (enabledIn === null || platform !== "linux" || prereq === null) return [];
  const h = prereq.host;
  if (prereq.ok) {
    return [{ level: "ok", message: `claude-code sandbox prerequisite (${enabledIn}): bwrap ${h.bwrap}, socat ${h.socat}, nested user namespaces inside bwrap; run gantry admission probe to test it` }];
  }
  return prereq.problems.map((p) => ({
    level: "warn" as const,
    message: `claude-code sandbox prerequisite missing (${enabledIn} enables the sandbox): ${p}. The sandbox cannot run as configured: with failIfUnavailable Claude Code refuses, without it commands run unsandboxed. See docs/guides/admission-probe.md`,
  }));
}

export const runSandboxDoctorCheck = (root: string): Effect.Effect<DoctorLine[], never, FsService | ProcService> =>
  Effect.gen(function* () {
    const enabledIn = yield* sandboxSettingsEnabled(root);
    if (enabledIn === null || process.platform !== "linux") return [];
    return sandboxDoctorLines(enabledIn, sandboxPrerequisite(yield* collectHostFactsEffect()), process.platform);
  });
