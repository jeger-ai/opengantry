import { parseLawFileDocument, type LawFileSource } from "./law-file.js";

/** Manifest shape (ADR-0052 A2): the Level-1 law file, parsed and validated without touching the filesystem. */
export type TrustThreshold = "Tier-1" | "Tier-2" | "Tier-3" | string;

export interface SkillEntry {
  desc?: string;
  trust_threshold: TrustThreshold;
  tmvc_roots: string[];
  forbidden_zones: string[];
  /** Planner-approved deterministic gate commands (optional allowlist). */
  gate_commands?: string[];
}

export interface Manifest {
  schema_version: string;
  skills: Record<string, SkillEntry>;
  path_risks: Record<string, string>;
  risk_keywords: string[];
  /** Globs requiring Teacher-stamped (CI: signed) commits to modify. */
  perimeter_protected?: string[];
}

function validatePerimeterProtected(o: Record<string, unknown>): void {
  if (o.perimeter_protected === undefined) return;
  if (!Array.isArray(o.perimeter_protected)) {
    throw new Error("MANIFEST: perimeter_protected must be an array when present");
  }
  for (const g of o.perimeter_protected) {
    if (typeof g !== "string" || g.length === 0) {
      throw new Error("MANIFEST: perimeter_protected items must be non-empty strings");
    }
  }
}

function validateSkillEntry(k: string, s: unknown): void {
  if (typeof s !== "object" || s === null) throw new Error(`MANIFEST: skills.${k} must be an object`);
  const sk = s as Record<string, unknown>;
  if (!("trust_threshold" in sk)) throw new Error(`MANIFEST: skills.${k} missing trust_threshold`);
  if (!("tmvc_roots" in sk)) throw new Error(`MANIFEST: skills.${k} missing tmvc_roots`);
  if (!("forbidden_zones" in sk)) throw new Error(`MANIFEST: skills.${k} missing forbidden_zones`);
  if (!Array.isArray(sk.tmvc_roots)) throw new Error(`MANIFEST: skills.${k}.tmvc_roots must be array`);
  if (!Array.isArray(sk.forbidden_zones)) {
    throw new Error(`MANIFEST: skills.${k}.forbidden_zones must be array`);
  }
  for (const p of [...sk.tmvc_roots, ...sk.forbidden_zones] as unknown[]) {
    if (/^(?:\s|\/.)/.test(String(p))) throw new Error(`MANIFEST: skills.${k}: "${String(p)}" covers no path; write it from the repository root without a leading slash or space`);
  }
  if (sk.gate_commands !== undefined) {
    if (!Array.isArray(sk.gate_commands)) {
      throw new Error(`MANIFEST: skills.${k}.gate_commands must be an array when present`);
    }
    for (const cmd of sk.gate_commands) {
      if (typeof cmd !== "string" || cmd.trim().length === 0) {
        throw new Error(`MANIFEST: skills.${k}.gate_commands items must be non-empty strings`);
      }
    }
  }
}

/** Mirrors scripts/validate-gxt.sh manifest checks (parity: manifest-parity.test.ts + manifest-validate.mjs). */
export function validateManifestShape(m: unknown): asserts m is Manifest {
  if (typeof m !== "object" || m === null) throw new Error("MANIFEST: not an object");
  const o = m as Record<string, unknown>;
  if (typeof o.schema_version !== "string" || o.schema_version.length === 0) {
    throw new Error("MANIFEST: schema_version must be a non-empty string");
  }
  if (typeof o.skills !== "object" || o.skills === null || Array.isArray(o.skills)) {
    throw new Error("MANIFEST: skills must be an object");
  }
  const skills = o.skills as Record<string, unknown>;
  if (Object.keys(skills).length === 0) throw new Error("MANIFEST: skills must be non-empty");
  if (typeof o.path_risks !== "object" || o.path_risks === null || Array.isArray(o.path_risks)) {
    throw new Error("MANIFEST: path_risks must be an object");
  }
  if (!Array.isArray(o.risk_keywords)) throw new Error("MANIFEST: risk_keywords must be an array");
  validatePerimeterProtected(o);
  for (const k of Object.keys(skills)) {
    validateSkillEntry(k, skills[k]);
  }
}

/** The manifest from a law-file source, validated. */
export function parseManifestSource(source: LawFileSource): Manifest {
  const raw = parseLawFileDocument(source);
  validateManifestShape(raw);
  return raw;
}
