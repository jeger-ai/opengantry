// MSN-0421 (#400 S2.4, A2.6): the schema corpus the two equivalence harnesses run over (scripts/freeze-zod-verdicts.mjs
// froze zod's verdicts over it; S2.8b, MSN-0441, deleted the script with zod). The corpus is spec F11 (the admission conformance files,
// the missions, the generated JSON Schemas and their examples), a seed for each schema F11 has no document for, and
// mutants: each document of a covering set with one key dropped, one value given the wrong type, or an unknown key
// added. Run records are not in it: no schema parses them (run-record.ts checks them by hand), so the slice that ports
// run-record.ts adds its own.
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Ajv2020 } from "ajv/dist/2020.js";
import type { Schema } from "effect";
import YAML from "yaml";
import * as schemas from "../src/schemas/index.js";

export const SCHEMAS = [
  "mission",
  "org-policy",
  "admission-request",
  "admission-decision",
  "admission-permit",
  "admission-receipt",
  "admission-journal-record",
  "admission-policy",
  "admission-advisory",
  "admission-capabilities",
  "admission-capability-row",
  "dependency-install",
  "verify-dependencies",
] as const;
export type SchemaName = (typeof SCHEMAS)[number];

/** Each schema's JSON Schema file, the one the JSON Schema harness checks; null where none is generated. */
export const JSON_SCHEMA_FILES: Record<SchemaName, string | null> = {
  mission: "templates/.gitagent/planner/MISSION.schema.yaml",
  "org-policy": "templates/.gitagent/planner/ORG-POLICY.schema.yaml",
  "admission-request": "schemas/admission/admission-request.v1.schema.json",
  "admission-decision": "schemas/admission/admission-decision.v1.schema.json",
  "admission-permit": "schemas/admission/admission-permit.v1.schema.json",
  "admission-receipt": "schemas/admission/admission-receipt.v1.schema.json",
  "admission-journal-record": "schemas/admission/admission-journal-record.v1.schema.json",
  "admission-policy": "schemas/admission/admission-policy.v1.schema.json",
  "admission-advisory": "schemas/admission/admission-advisory.v1.schema.json",
  "admission-capabilities": "schemas/admission/admission-capabilities.v1.schema.json",
  "admission-capability-row": null,
  "dependency-install": null,
  "verify-dependencies": null,
};

interface SafeParse {
  safeParse(value: unknown): { success: true } | { success: false; error: { issues: readonly { path: readonly PropertyKey[] }[] } };
}

/** An Effect Schema decoder in the zod rows' shape: `schemaProblems` decodes with every problem and no unknown key. */
const effect = (schema: Schema.ConstraintDecoder<unknown>): SafeParse & { readonly effect: true } => ({
  effect: true,
  safeParse: (value) => {
    const problems = schemas.schemaProblems(schema, value);
    return problems === null ? { success: true } : { success: false, error: { issues: problems } };
  },
});

/** The decoders, each an Effect Schema since S2.5 (S2.5a: mission, org-policy; S2.5b: decision, permit; S2.5c: the rest); the frozen verdicts stay. */
const ZOD: Record<SchemaName, SafeParse> = {
  mission: effect(schemas.missionSchema),
  "org-policy": effect(schemas.orgPolicySchema),
  "admission-request": effect(schemas.admissionRequestSchema),
  "admission-decision": effect(schemas.admissionDecisionSchema),
  "admission-permit": effect(schemas.admissionPermitSchema),
  "admission-receipt": effect(schemas.admissionReceiptSchema),
  "admission-journal-record": effect(schemas.admissionJournalRecordSchema),
  "admission-policy": effect(schemas.admissionPolicySchema),
  "admission-advisory": effect(schemas.admissionAdvisorySchema),
  "admission-capabilities": effect(schemas.admissionCapabilityReportSchema),
  "admission-capability-row": effect(schemas.admissionCapabilityRowSchema),
  "dependency-install": effect(schemas.dependencyInstallSchema),
  "verify-dependencies": effect(schemas.verifyDependenciesSchema),
};

/** The rows whose decoder is an Effect Schema, read from the table above so each port extends it (MSN-0435). */
export const EFFECT_SCHEMAS: readonly SchemaName[] = SCHEMAS.filter((name) => "effect" in ZOD[name]);

/** A verdict: accepted or not, and the sorted set of issue paths (`/a/0/b`, `` for the root). */
export interface Verdict {
  readonly ok: boolean;
  readonly paths: readonly string[];
}

export function zodVerdict(schema: SchemaName, value: unknown): Verdict {
  const r = ZOD[schema].safeParse(value);
  if (r.success) return { ok: true, paths: [] };
  const paths = new Set(r.error.issues.map((i) => i.path.map((p) => `/${String(p)}`).join("")));
  return { ok: false, paths: [...paths].sort() };
}

export interface Base {
  readonly id: string;
  readonly schema: SchemaName;
  readonly value: unknown;
  /** sha256 of the source text (the line, for a journal record). */
  readonly sha256: string;
}

export interface Case {
  readonly id: string;
  readonly schema: SchemaName;
  readonly value: unknown;
}

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

/** Which schema an admission example file holds: `request.*`, `invalid.permit.*`, `policy.json`; null for none. */
function admissionSchemaOf(file: string): SchemaName | null {
  const kind = file.startsWith("invalid.") ? file.split(".")[1] : file.split(".")[0];
  const named: Record<string, SchemaName> = {
    request: "admission-request",
    decision: "admission-decision",
    permit: "admission-permit",
    policy: "admission-policy",
    "capability-row": "admission-capability-row",
  };
  return named[kind] ?? null;
}

const ADMISSION_DIR = "test/conformance/admission";
export const SEEDS_DIR = "packages/core/tests/fixtures/schema-seeds";

/**
 * The corpus documents under `root`, sorted by id, and the corpus files no schema reads (`digests.json`, the run
 * records). Missions are `.gitagent/missions/MSN-*.yaml`, read with `yaml` as the mission parser reads them. The
 * JSON Schema files of `JSON_SCHEMA_FILES` are what the JSON Schema harness checks, not documents.
 */
export function corpusBases(root: string): { bases: Base[]; noSchema: string[] } {
  const bases: Base[] = [];
  const noSchema: string[] = [];
  const read = (rel: string) => fs.readFileSync(path.join(root, rel), "utf8");
  const missionsDir = ".gitagent/missions";
  for (const f of fs.readdirSync(path.join(root, missionsDir)).sort()) {
    if (!/^MSN-.*\.yaml$/.test(f)) continue;
    const rel = `${missionsDir}/${f}`;
    const text = read(rel);
    bases.push({ id: `mission:${rel}`, schema: "mission", value: YAML.parse(text) as unknown, sha256: sha256(text) });
  }
  for (const f of fs.readdirSync(path.join(root, ADMISSION_DIR)).sort()) {
    const rel = `${ADMISSION_DIR}/${f}`;
    const text = read(rel);
    if (f === "journal.jsonl") {
      text.split("\n").forEach((line, i) => {
        if (line.trim() === "") return;
        bases.push({ id: `admission-journal-record:${rel}#${i + 1}`, schema: "admission-journal-record", value: JSON.parse(line) as unknown, sha256: sha256(line) });
      });
      continue;
    }
    const schema = admissionSchemaOf(f);
    if (schema === null) {
      noSchema.push(rel);
      continue;
    }
    bases.push({ id: `${schema}:${rel}`, schema, value: JSON.parse(text) as unknown, sha256: sha256(text) });
  }
  for (const f of fs.readdirSync(path.join(root, SEEDS_DIR)).sort()) {
    const schema = f.replace(/\.json$/, "") as SchemaName;
    if (!SCHEMAS.includes(schema)) throw new Error(`schema-corpus: seed ${f} names no schema`);
    const rel = `${SEEDS_DIR}/${f}`;
    const text = read(rel);
    bases.push({ id: `${schema}:${rel}`, schema, value: JSON.parse(text) as unknown, sha256: sha256(text) });
  }
  for (const f of fs.readdirSync(path.join(root, ".gitagent/runs")).sort()) noSchema.push(`.gitagent/runs/${f}`);
  return { bases: bases.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)), noSchema };
}

type Json = null | boolean | number | string | Json[] | { [k: string]: Json };
const isObject = (v: unknown): v is Record<string, Json> => v !== null && typeof v === "object" && !Array.isArray(v);

/** Every node's path (object keys; an array's first element only), in document order. */
function nodes(value: unknown, at: (string | number)[] = []): (string | number)[][] {
  const out: (string | number)[][] = [];
  if (isObject(value)) for (const k of Object.keys(value)) out.push([...at, k], ...nodes(value[k], [...at, k]));
  else if (Array.isArray(value) && value.length > 0) out.push([...at, 0], ...nodes(value[0], [...at, 0]));
  return out;
}

/** The shape a node path has, array indices read as `[]`, so documents can be compared by what they exercise. */
const shapeOf = (p: (string | number)[]) => p.map((s) => (typeof s === "number" ? "[]" : s)).join("/");

/** The bases whose mutants are frozen: per schema, in id order, each base that has a node shape no earlier one has. */
export function coveringSet(bases: readonly Base[]): Base[] {
  const seen = new Map<SchemaName, Set<string>>();
  return bases.filter((b) => {
    const shapes = seen.get(b.schema) ?? new Set<string>();
    seen.set(b.schema, shapes);
    const fresh = nodes(b.value).map(shapeOf).filter((s) => !shapes.has(s));
    fresh.forEach((s) => shapes.add(s));
    return fresh.length > 0;
  });
}

/** A value of another JSON type: a string becomes a number, a number or boolean a string, null a number. */
function retyped(v: unknown): Json {
  if (typeof v === "string") return 0;
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  if (v === null) return 0;
  return Array.isArray(v) ? {} : [];
}

function edit(value: unknown, at: readonly (string | number)[], f: (parent: Json[] | Record<string, Json>, key: string | number) => void): unknown {
  const copy = structuredClone(value) as Json;
  let parent = copy as Json[] | Record<string, Json>;
  for (const k of at.slice(0, -1)) parent = (parent as Record<string, Json>)[k as string] as Json[] | Record<string, Json>;
  f(parent, at[at.length - 1]);
  return copy;
}

const pointer = (p: readonly (string | number)[]) => p.map((s) => `/${String(s)}`).join("");

/** The base's mutants: each node dropped (an array element removed) and retyped, and an unknown key in each object. */
export function mutants(base: Base): Case[] {
  const out: Case[] = [];
  const objects: (string | number)[][] = isObject(base.value) ? [[]] : [];
  for (const p of nodes(base.value)) {
    out.push({ id: `${base.id}#drop:${pointer(p)}`, schema: base.schema, value: edit(base.value, p, (o, k) => (Array.isArray(o) ? o.splice(k as number, 1) : delete o[k])) });
    out.push({ id: `${base.id}#retype:${pointer(p)}`, schema: base.schema, value: edit(base.value, p, (o, k) => ((o as Record<string, Json>)[k] = retyped((o as Record<string, Json>)[k]))) });
    let node: unknown = base.value;
    for (const k of p) node = (node as Record<string, unknown>)[k as string];
    if (isObject(node)) objects.push(p);
  }
  for (const p of objects) {
    const value = p.length === 0 ? { ...(base.value as object), x_unknown: 1 } : edit(base.value, p, (o, k) => ((o as Record<string, Json>)[k] = { ...((o as Record<string, Json>)[k] as object), x_unknown: 1 }));
    out.push({ id: `${base.id}#unknown:${pointer(p)}`, schema: base.schema, value });
  }
  return out;
}

/** The frozen form of one schema's verdicts: the bases with their digests, and each case's zod and JSON Schema verdicts. */
export interface Frozen {
  readonly bases: Record<string, string>;
  readonly verdicts: Record<string, Verdict & { readonly json: boolean | null }>;
}

export const FROZEN_DIR = "packages/core/tests/fixtures/zod-verdicts";

/** The committed frozen verdicts of `schema`. */
export function loadFrozen(root: string, schema: SchemaName): Frozen {
  return JSON.parse(fs.readFileSync(path.join(root, FROZEN_DIR, `${schema}.json`), "utf8")) as Frozen;
}

/** The frozen bases among `all` (a mission added after the freeze is not one), and their cases: each base, and the
 * mutants of the covering set, which is chosen among the frozen bases so it is the set the freeze chose. */
export function frozenCases(all: readonly Base[], schema: SchemaName, frozen: Frozen): { bases: Base[]; cases: Case[] } {
  const bases = all.filter((b) => b.schema === schema && b.id in frozen.bases);
  const covering = new Set(coveringSet(bases).map((b) => b.id));
  const cases = bases.flatMap((b) => [{ id: b.id, schema, value: b.value }, ...(covering.has(b.id) ? mutants(b) : [])]);
  return { bases, cases };
}

/** A validator per schema from its JSON Schema file under `root` (ajv/dist/2020; formats are not asserted). */
export function jsonSchemaValidators(root: string): Partial<Record<SchemaName, (value: unknown) => boolean>> {
  const ajv = new Ajv2020({ strict: false, allErrors: true, logger: false });
  const out: Partial<Record<SchemaName, (value: unknown) => boolean>> = {};
  for (const schema of SCHEMAS) {
    const file = JSON_SCHEMA_FILES[schema];
    if (file === null) continue;
    const text = fs.readFileSync(path.join(root, file), "utf8");
    const validate = ajv.compile(file.endsWith(".yaml") ? (YAML.parse(text) as object) : (JSON.parse(text) as object));
    out[schema] = (value) => validate(value);
  }
  return out;
}
