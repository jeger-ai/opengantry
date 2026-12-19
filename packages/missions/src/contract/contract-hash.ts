import crypto from "node:crypto";
import YAML from "yaml";
import { canonicalJson } from "#core/canonical-json.js";
import { Effect } from "effect";
import { GXT_ERROR } from "#core/error-codes.js";
import { EXIT_CODE } from "#core/exit-codes.js";
import { refusal, type RefusalOf } from "#core/refusal.js";
import { CONTRACT_ARRAY_KEYS, CONTRACT_BOOLEAN_KEYS, type MissionContract } from "#core/contract-types.js";

/**
 * POSIX separators, no leading `./`, collapsed slashes. Directory-like segments get a single
 * trailing `/` so `src/ui` and `src/ui/` hash alike; last-segment file names (contain `.`) do not.
 */
export function normalizeContractPath(raw: string): string {
  let p = raw.trim().replace(/\\/g, "/").replace(/\/{2,}/g, "/");
  while (p.startsWith("./")) p = p.slice(2);
  if (p.length > 1) p = p.replace(/\/+$/, "");
  if (p.length === 0) return p;
  const last = p.split("/").pop() ?? p;
  const looksLikeFile = last.includes(".") && last !== "." && last !== "..";
  return looksLikeFile || p.endsWith("/") ? p : `${p}/`;
}

function normalizeSpecifier(raw: string): string {
  return raw.trim();
}

function sortedUnique(values: readonly string[]): string[] {
  return [...new Set(values.filter((v) => v.length > 0))].sort();
}

/**
 * Canonical contract form: path lists normalized + sorted + deduped, import lists trimmed +
 * sorted + deduped, empty lists and false booleans omitted. This is the only form written to
 * mission YAML and the only form hashed, so key or array order can never produce a false
 * GXT_CONTRACT_TAMPERED.
 */
export function normalizeContract(contract: MissionContract): MissionContract {
  const out: MissionContract = {};
  for (const key of CONTRACT_ARRAY_KEYS) {
    const raw = contract[key];
    if (!Array.isArray(raw) || raw.length === 0) continue;
    const isPathList = key === "tmvc_roots" || key === "forbidden_zones";
    const values = sortedUnique(raw.map((v) => (isPathList ? normalizeContractPath(v) : normalizeSpecifier(v))));
    if (values.length > 0) out[key] = values;
  }
  for (const key of CONTRACT_BOOLEAN_KEYS) {
    if (contract[key] === true) out[key] = true;
  }
  return out;
}

export function contractSha256(contract: MissionContract): string {
  return crypto.createHash("sha256").update(canonicalJson(normalizeContract(contract)), "utf8").digest("hex");
}

/** Accept a bare contract object or `{ contract: … }` YAML document. */
export function parseContractYaml(body: string): Effect.Effect<MissionContract, RefusalOf<typeof GXT_ERROR.INVALID_ARGUMENT>> {
  return Effect.gen(function* () {
    // A body that is not YAML stays the parser's own error (a defect), as it was.
    const doc = yield* Effect.sync(() => YAML.parse(body) as { contract?: MissionContract } | MissionContract | null);
    if (!doc || typeof doc !== "object") return yield* Effect.fail(refusal(GXT_ERROR.INVALID_ARGUMENT, "contract YAML is not an object", { exitCode: EXIT_CODE.USAGE }));
    const block = "contract" in doc && doc.contract ? doc.contract : (doc as MissionContract);
    return normalizeContract(block);
  });
}
