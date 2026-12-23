import path from "node:path";
import { REL_ARCHITECTURE_ACCESS_SKILL, REL_ARCHITECTURE_DISCOVERY_SKILL, REL_ARCHITECTURE_POINTER_YAML } from "#core/constants.js";
import { Effect } from "effect";
import { GXT_ERROR } from "#core/error-codes.js";
import { EXIT_CODE } from "#core/exit-codes.js";
import { parseLawFileDocument } from "#core/law-file.js";
import { refusal, type RefusalOf } from "#core/refusal.js";
import { readLawFileAtEffect } from "#git/repo-text.js";
import type { FsError, FsService } from "#git/services.js";

type ArchitectureDocKind = "file" | "directory" | "external" | "unset";

interface ArchitectureDiscovery {
  skill?: string;
}

interface ArchitectureAccess {
  required: boolean;
  tool?: string;
  skill?: string;
  credential_slot?: string;
  auth_hint?: string;
  detect?: string[];
}

export interface ArchitecturePointer {
  schema_version: string;
  kind: ArchitectureDocKind;
  location: string;
  read_hint: string;
  access?: ArchitectureAccess;
  discovery?: ArchitectureDiscovery;
}

/** An invalid or missing architecture pointer (MSN-0457); exit 2, as the arch commands' boundary gave. */
type PointerRefusal = RefusalOf<typeof GXT_ERROR.ARCH_POINTER_INVALID>;
type Valid<A> = Effect.Effect<A, PointerRefusal>;
const invalid = (message: string): Effect.Effect<never, PointerRefusal> =>
  Effect.fail(refusal(GXT_ERROR.ARCH_POINTER_INVALID, message, { exitCode: EXIT_CODE.USAGE }));

const ARCHITECTURE_POINTER_SCHEMA_VERSION = "0.1.0" as const;

const VALID_KINDS = new Set<ArchitectureDocKind>(["file", "directory", "external", "unset"]);

const DEFAULT_ACCESS_SKILL = REL_ARCHITECTURE_ACCESS_SKILL;
const DEFAULT_DISCOVERY_SKILL = REL_ARCHITECTURE_DISCOVERY_SKILL;

function optionalTrimmedString(o: Record<string, unknown>, key: string, label: string): Valid<string | undefined> {
  if (o[key] == null) return Effect.succeed(undefined);
  const value = o[key];
  if (typeof value !== "string" || !value.trim()) return invalid(`architecture pointer: ${label} invalid`);
  return Effect.succeed(value.trim());
}

function repoRelativeSkill(skill: string, field: string): Valid<string> {
  if (skill.includes("..")) return invalid(`architecture pointer: ${field} must not contain ..`);
  return Effect.succeed(skill.replace(/\\/g, "/"));
}

function validateDiscovery(raw: unknown): Valid<ArchitectureDiscovery> {
  return Effect.gen(function* () {
    if (raw == null || typeof raw !== "object") return yield* invalid("architecture pointer: discovery must be an object");
    const o = raw as Record<string, unknown>;
    const discovery: ArchitectureDiscovery = {};
    const skill = yield* optionalTrimmedString(o, "skill", "discovery.skill");
    if (skill != null) discovery.skill = yield* repoRelativeSkill(skill, "discovery.skill");
    return discovery;
  });
}

function validateAccess(raw: unknown): Valid<ArchitectureAccess> {
  return Effect.gen(function* () {
    if (raw == null || typeof raw !== "object") return yield* invalid("architecture pointer: access must be an object");
    const o = raw as Record<string, unknown>;
    if (typeof o.required !== "boolean") return yield* invalid("architecture pointer: access.required must be boolean");
    const access: ArchitectureAccess = { required: o.required };
    const tool = yield* optionalTrimmedString(o, "tool", "access.tool");
    if (tool != null) access.tool = tool;
    const skill = yield* optionalTrimmedString(o, "skill", "access.skill");
    if (skill != null) access.skill = yield* repoRelativeSkill(skill, "access.skill");
    const credentialSlot = yield* optionalTrimmedString(o, "credential_slot", "access.credential_slot");
    if (credentialSlot != null) access.credential_slot = credentialSlot;
    const authHint = yield* optionalTrimmedString(o, "auth_hint", "access.auth_hint");
    if (authHint != null) access.auth_hint = authHint;
    if (o.detect != null) {
      if (!Array.isArray(o.detect) || o.detect.some((d) => typeof d !== "string" || !d.trim())) {
        return yield* invalid("architecture pointer: access.detect must be string array");
      }
      access.detect = o.detect.map((d) => (d as string).trim()).filter(Boolean);
    }
    return access;
  });
}

function validatePointerLocation(docKind: ArchitectureDocKind, location: string): Valid<string> {
  const loc = location.trim();
  if (docKind !== "unset" && loc.length === 0) return invalid("architecture pointer: location required unless kind is unset");
  if (loc.includes("..")) return invalid("architecture pointer: location must not contain ..");
  const isUrl = /^https?:\/\//i.test(loc);
  if (docKind === "external") {
    if (path.isAbsolute(loc) && !isUrl) return invalid("architecture pointer: external location must be http(s) URL or repo-relative MCP id");
  } else if (docKind !== "unset" && path.isAbsolute(loc)) {
    return invalid("architecture pointer: location must be repo-relative");
  }
  return Effect.succeed(loc);
}

/** A parsed architecture pointer, validated; the first problem refuses GXT_ARCH_POINTER_INVALID (MSN-0457). */
export function validateArchitecturePointer(raw: unknown): Valid<ArchitecturePointer> {
  return Effect.gen(function* () {
    if (raw == null || typeof raw !== "object") return yield* invalid("architecture pointer must be a JSON object");
    const o = raw as Record<string, unknown>;
    const schema_version = o.schema_version;
    const kind = o.kind;
    const location = o.location;
    const read_hint = o.read_hint;

    if (typeof schema_version !== "string" || schema_version.length === 0) return yield* invalid("architecture pointer: schema_version required");
    if (schema_version !== ARCHITECTURE_POINTER_SCHEMA_VERSION) {
      return yield* invalid(`architecture pointer: unsupported schema_version ${schema_version} (expected ${ARCHITECTURE_POINTER_SCHEMA_VERSION})`);
    }
    if (typeof kind !== "string" || !VALID_KINDS.has(kind as ArchitectureDocKind)) {
      return yield* invalid("architecture pointer: kind must be unset, file, directory, or external");
    }
    if (typeof location !== "string") return yield* invalid("architecture pointer: location must be a string");
    if (typeof read_hint !== "string" || read_hint.trim().length === 0) return yield* invalid("architecture pointer: read_hint required");

    const docKind = kind as ArchitectureDocKind;
    const loc = yield* validatePointerLocation(docKind, location);

    const pointer: ArchitecturePointer = {
      schema_version,
      kind: docKind,
      location: loc,
      read_hint: read_hint.trim(),
    };
    if (o.access != null) pointer.access = yield* validateAccess(o.access);
    if (o.discovery != null) pointer.discovery = yield* validateDiscovery(o.discovery);
    return pointer;
  });
}

/** The repository's architecture pointer (YAML or JSON law file), validated; missing or invalid refuses GXT_ARCH_POINTER_INVALID. */
export function loadArchitecturePointer(
  repoRoot: string,
): Effect.Effect<ArchitecturePointer, PointerRefusal | RefusalOf<typeof GXT_ERROR.LAW_FILE_AMBIGUOUS> | FsError, FsService> {
  return Effect.gen(function* () {
    const source = yield* readLawFileAtEffect(repoRoot, "architecture-pointer");
    if (!source) return yield* invalid(`${REL_ARCHITECTURE_POINTER_YAML} missing — run gantry init or add the pointer manually`);
    let parsed: unknown;
    try {
      parsed = parseLawFileDocument(source);
    } catch {
      return yield* invalid(`${source.rel} is not valid ${source.kind.toUpperCase()}`);
    }
    return yield* validateArchitecturePointer(parsed);
  });
}

function resolveArchitectureAccessSkill(pointer: ArchitecturePointer): string {
  return pointer.access?.skill ?? DEFAULT_ACCESS_SKILL;
}

export function resolveArchitectureDiscoverySkill(pointer: ArchitecturePointer): string {
  return pointer.discovery?.skill ?? DEFAULT_DISCOVERY_SKILL;
}

export function summarizeArchitecturePointer(pointer: ArchitecturePointer): string {
  const lines = [
    `kind=${pointer.kind}`,
    `location=${pointer.location || "(none)"}`,
    `read_hint=${pointer.read_hint}`,
    `discovery.skill=${resolveArchitectureDiscoverySkill(pointer)}`,
  ];
  if (pointer.access) {
    lines.push(`access.required=${pointer.access.required}`);
    if (pointer.access.tool) lines.push(`access.tool=${pointer.access.tool}`);
    lines.push(`access.skill=${resolveArchitectureAccessSkill(pointer)}`);
    if (pointer.access.credential_slot) lines.push(`access.credential_slot=${pointer.access.credential_slot}`);
    if (pointer.access.auth_hint) lines.push(`access.auth_hint=${pointer.access.auth_hint}`);
    if (pointer.access.detect?.length) lines.push(`access.detect=${pointer.access.detect.join(",")}`);
  }
  return lines.join("\n");
}
