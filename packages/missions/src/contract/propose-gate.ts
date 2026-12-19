import path from "node:path";
import { Effect } from "effect";
import { type Io, jsonOf, textIfPresent } from "./contract-io.js";
import type { SkillEntry } from "#core/manifest.js";

export interface ProposedGate {
  command: string;
  successSubstring: string | null;
}

function packageScripts(root: string): Io<string[]> {
  return Effect.map(textIfPresent(path.join(root, "package.json")), (text) => {
    const scripts = text === null ? undefined : jsonOf<{ scripts?: Record<string, string> } | null>(text)?.scripts;
    return scripts ? Object.keys(scripts).sort() : [];
  });
}

function rootSegmentHits(command: string, roots: readonly string[]): number {
  let hits = 0;
  for (const root of roots) {
    const seg = root.replace(/\/$/, "").split("/").filter(Boolean).pop();
    if (seg && command.includes(seg)) hits += 1;
  }
  return hits;
}

/**
 * Prefer a skill allowlist entry whose text names a proposed TMVC root segment (e.g. `test:billing`),
 * else the first allowlisted command. `package.json` script names are a secondary signal when no
 * allowlist exists. Falls back to `echo OK` so interrogation can raise `missing_test_criteria`.
 */
export function proposeGate(input: {
  root: string;
  skill: SkillEntry | undefined;
  proposedRoots: readonly string[];
  explicitCommand?: string;
  explicitSuccess?: string;
}): Io<{ gate: ProposedGate; rationale: string }> {
  return Effect.gen(function* () {
  if (input.explicitCommand?.trim()) {
    const command = input.explicitCommand.trim();
    return {
      gate: {
        command,
        successSubstring: input.explicitSuccess !== undefined ? input.explicitSuccess.trim() || null : null,
      },
      rationale: `gate_command from --gate-command: ${command}`,
    };
  }

  const allow = input.skill?.gate_commands ?? [];
  if (allow.length > 0) {
    const ranked = [...allow].sort((a, b) => rootSegmentHits(b, input.proposedRoots) - rootSegmentHits(a, input.proposedRoots) || a.localeCompare(b));
    const command = ranked[0]!;
    return { gate: { command, successSubstring: null }, rationale: `gate_command from skill allowlist: ${command}` };
  }

  const scripts = yield* packageScripts(input.root);
  const scriptHit = scripts.find((s) => rootSegmentHits(`npm run ${s}`, input.proposedRoots) > 0);
  if (scriptHit) {
    const command = `npm run ${scriptHit}`;
    return { gate: { command, successSubstring: null }, rationale: `gate_command from package.json script matching a TMVC segment: ${command}` };
  }

  return {
    gate: { command: "echo OK", successSubstring: "OK" },
    rationale: "gate_command fallback echo OK (no skill allowlist; interrogation may raise missing_test_criteria)",
  };
  });
}
