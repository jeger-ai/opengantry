import path from "node:path";
import { Effect } from "effect";
import { type FsError, FsService } from "#git/services.js";
import { textIfPresent } from "./git-io.js";
import YAML from "yaml";

/** Gitignored note listing the active mission's repo-relative TMVC roots for Aider. */
export const AIDER_TMVC_SCOPE_REL = ".gitagent/tmp/aider-tmvc-scope.md";

const AIDER_CONF_REL = ".aider.conf.yml";

function formatAiderTmvcScope(roots: readonly string[]): string {
  const listed = roots.length === 0 ? "- (none)" : roots.map((root) => `- ${root}`).join("\n");
  return `# Active TMVC\n\nAllowed roots:\n${listed}\n\nDo not edit paths outside these roots.\n`;
}

/** Append `entry` under `read:` once. Leaves a non-sequence `read:` value untouched. */
export function ensureAiderConfRead(confBody: string, entry: string): { body: string; changed: boolean } {
  const doc = YAML.parseDocument(confBody);
  const read = doc.get("read");
  if (YAML.isSeq(read)) {
    const values = read.toJSON() as unknown[];
    if (values.includes(entry)) return { body: confBody, changed: false };
    read.add(entry);
    return { body: String(doc), changed: true };
  }
  if (read === undefined || read === null) {
    doc.set("read", [entry]);
    return { body: String(doc), changed: true };
  }
  return { body: confBody, changed: false };
}

interface AiderScopeWriteResult {
  scopeFile: string;
  confPatched: boolean;
}

export function writeAiderTmvcScope(repoRoot: string, roots: readonly string[]): Effect.Effect<AiderScopeWriteResult, FsError, FsService> {
  return Effect.gen(function* () {
    const fsys = yield* FsService;
    const scopeAbs = path.join(repoRoot, ...AIDER_TMVC_SCOPE_REL.split("/"));
    yield* fsys.makeDirectory(path.dirname(scopeAbs));
    yield* fsys.writeAtomic(scopeAbs, formatAiderTmvcScope(roots));
    const confAbs = path.join(repoRoot, AIDER_CONF_REL);
    const current = yield* textIfPresent(confAbs);
    if (current === null) return { scopeFile: AIDER_TMVC_SCOPE_REL, confPatched: false };
    const next = ensureAiderConfRead(current, AIDER_TMVC_SCOPE_REL);
    if (next.changed) yield* fsys.writeAtomic(confAbs, next.body);
    return { scopeFile: AIDER_TMVC_SCOPE_REL, confPatched: next.changed };
  });
}
