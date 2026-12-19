import { isPathUnderRoot } from "#core/law.js";
import path from "node:path";
import { Effect } from "effect";
import { exists, type Io } from "./contract-io.js";
import { normalizeContractPath } from "./contract-hash.js";

const PATH_TOKEN_RE = /(?:\.{0,2}\/)?[A-Za-z0-9_.@-]+(?:\/[A-Za-z0-9_.@-]+)+\/?/g;

/** Path-like tokens from intent prose (same regex as contract propose). */
function intentPathTokens(intent: string): string[] {
  const out: string[] = [];
  for (const m of intent.matchAll(PATH_TOKEN_RE)) {
    const norm = normalizeContractPath(m[0]!);
    if (norm && !norm.includes("://")) out.push(norm);
  }
  return out;
}

function intersectWithSkillRoots(
  candidates: readonly string[],
  skillRoots: readonly string[],
): string[] {
  if (skillRoots.length === 0) return [...candidates];
  return candidates.filter((c) => skillRoots.some((s) => isPathUnderRoot(c, s)));
}

/** Intent/--path hints that exist on disk and sit under skill roots. */
export function existingHintedPaths(
  root: string,
  intent: string,
  paths: readonly string[] | undefined,
  skillRoots: readonly string[],
): Io<string[]> {
  const hinted = [...new Set([...intentPathTokens(intent), ...(paths ?? []).map(normalizeContractPath)])];
  return Effect.map(Effect.filter(hinted, (p) => exists(path.join(root, p.replace(/\/$/, "")))), (existing) => intersectWithSkillRoots([...existing].sort(), skillRoots));
}
