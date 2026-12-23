import path from "node:path";
import { Effect } from "effect";
import YAML from "yaml";
import { CLI_NAME, LEGISLATE_TRACE_PLACEHOLDER, MSN_ID_PATTERN, REL_MISSION_SCHEMA } from "#core/constants.js";
import { contractSha256, normalizeContract } from "../contract/contract-hash.js";
import { EXIT_CODE } from "#core/exit-codes.js";
import { refusal, type Refusal } from "#core/refusal.js";
import { type FsError, FsService } from "#git/services.js";
import { hintMissionNoGate } from "../fix-hints.js";
import { GXT_ERROR } from "#core/error-codes.js";
import { assertTypedAdapterSingleCommand } from "./adapter-command-guard.js";
import { normalizeTraceStatus } from "#core/trace-status.js";
import {
  INTERROGATION_FINDING_KINDS,
  type InterrogationFindingKind,
  type InterrogationRow,
} from "#core/interrogation.js";
import { DEFAULT_GATE_ADAPTER } from "#core/gate-adapter.js";
import { type ParsedMission, type TraceRow, type YamlMission } from "#core/mission-types.js";
import { assertMissionSchemaValid, schemaInvalid } from "./validator.js";
import {
  parseMarkdownMission,
} from "./formatter.js";

export function isValidMsnId(id: string): boolean {
  return MSN_ID_PATTERN.test(id.trim());
}

function pickMsnFromYamlRecord(o: Record<string, unknown>): string | null {
  const a = o.msn_id;
  const b = o.msnId;
  for (const v of [a, b]) {
    if (typeof v === "string" && MSN_ID_PATTERN.test(v)) return v;
  }
  return null;
}

/** Parse first YAML frontmatter block (`---` … `---`) when present. */
function tryParseYamlFrontmatter(body: string): Record<string, unknown> | null {
  const lines = body.split("\n");
  if (lines[0]?.trim() !== "---") return null;
  let end = -1;
  for (let i = 1; i < lines.length; i++) {
    if (lines[i]?.trim() === "---") {
      end = i;
      break;
    }
  }
  if (end < 1) return null;
  const block = lines.slice(1, end).join("\n");
  if (!block.trim()) return null;
  try {
    const doc = YAML.parse(block) as unknown;
    if (typeof doc !== "object" || doc === null) return null;
    return doc as Record<string, unknown>;
  } catch {
    return null;
  }
}

/**
 * Parser-owned mission MSN resolution (YAML, frontmatter, markdown template lines).
 */
export function extractMsnIdFromMissionBody(body: string, extLower: string): string | null {
  if (extLower === ".yaml" || extLower === ".yml") {
    try {
      const doc = YAML.parse(body) as unknown;
      if (typeof doc === "object" && doc !== null) {
        const fromRoot = pickMsnFromYamlRecord(doc as Record<string, unknown>);
        if (fromRoot) return fromRoot;
      }
    } catch {
      /* fall through to markdown cues */
    }
  }

  const fm = tryParseYamlFrontmatter(body);
  if (fm) {
    const fromFm = pickMsnFromYamlRecord(fm);
    if (fromFm) return fromFm;
  }

  const bracket = body.match(/^\[(MSN-\d{4})\]/m);
  if (bracket?.[1] && MSN_ID_PATTERN.test(bracket[1])) return bracket[1];

  const missionHeading = body.match(/# Mission:\s*\[?(MSN-\d{4})\]?/i);
  if (missionHeading?.[1]) return missionHeading[1];

  return null;
}

export function extractMsnIdFromMissionPath(missionAbsolutePath: string): Effect.Effect<string | null, never, FsService> {
  return Effect.gen(function* () {
    const fsys = yield* FsService;
    // eslint-disable-next-line no-restricted-syntax -- refusal-ok: an unreadable mission names no MSN, as before
    const body = yield* Effect.orElseSucceed(fsys.readText(missionAbsolutePath), () => null);
    return body === null ? null : extractMsnIdFromMissionBody(body, path.extname(missionAbsolutePath).toLowerCase());
  });
}

interface MissionTraceRowStub {
  dod_id: string;
  trace_quote: string;
  anchor: string;
  status: string;
}

interface MissionYamlEmitOptions {
  header: string;
  doc: Record<string, unknown>;
}

/** Shared mission YAML emitter for legislate and upgrade scaffolds. */
export function buildMissionYamlScaffold(opts: MissionYamlEmitOptions): string {
  return `${opts.header}${YAML.stringify(opts.doc)}`;
}

/** Shared legislative trace stub row for mission YAML scaffolds. */
export function buildLegislativeTraceRows(): MissionTraceRowStub[] {
  return [
    {
      dod_id: "1",
      trace_quote: LEGISLATE_TRACE_PLACEHOLDER,
      anchor: "1",
      status: "PENDING",
    },
  ];
}

function ensureMissionSchemaFileExists(root: string): Effect.Effect<void, FsError | Refusal, FsService> {
  return Effect.gen(function* () {
    const fsys = yield* FsService;
    const schemaPath = path.join(root, REL_MISSION_SCHEMA);
    if ((yield* fsys.stat(schemaPath, { follow: true })) === null) return yield* schemaInvalid(`gantry: missing MISSION schema at ${REL_MISSION_SCHEMA}`);
    const text = yield* fsys.readText(schemaPath);
    // A schema file that is not YAML stays the parser's own error (a defect), as it was.
    yield* Effect.sync(() => YAML.parse(text));
  });
}

function parseInterrogationRows(rows: NonNullable<YamlMission["interrogation"]>): Effect.Effect<InterrogationRow[], Refusal> {
  return Effect.forEach(rows, (r) => {
    if (!INTERROGATION_FINDING_KINDS.includes(r.kind as InterrogationFindingKind)) {
      return schemaInvalid(`interrogation row kind must be one of: ${INTERROGATION_FINDING_KINDS.join(", ")}`);
    }
    return Effect.succeed({
      finding_id: r.finding_id,
      kind: r.kind as InterrogationFindingKind,
      question: r.question,
      hypothesis: r.hypothesis,
      operator_answer: r.operator_answer,
      ...(r.adr_refs && r.adr_refs.length > 0 ? { adr_refs: [...r.adr_refs] } : {}),
    });
  });
}

/** Contract block must carry its own canonical hash; drift here means an unsealed edit. */
function parseContractBlock(absPath: string, data: YamlMission): Effect.Effect<Pick<ParsedMission, "contract" | "contractSha256">, Refusal> {
  if (!data.contract) return Effect.succeed({ contract: null, contractSha256: data.contract_sha256 ?? null });
  const contract = normalizeContract(data.contract);
  const expected = contractSha256(contract);
  if (data.contract_sha256 !== expected) {
    return Effect.fail(
      refusal(GXT_ERROR.CONTRACT_TAMPERED, `${GXT_ERROR.CONTRACT_TAMPERED}: contract_sha256 does not match contract block in ${absPath} (expected ${expected})`, {
        hint: "Do not hand-edit a sealed contract. Re-legislate the mission (gantry legislate --contract-file …) so the Planner stamps a new contract hash.",
        exitCode: EXIT_CODE.USAGE,
      }),
    );
  }
  return Effect.succeed({ contract, contractSha256: expected });
}

function parsedMissionFromYaml(absPath: string, data: YamlMission): Effect.Effect<ParsedMission, Refusal> {
  return Effect.gen(function* () {
  const traceRows: TraceRow[] = (data.trace_rows ?? []).map((r) => ({
    dodId: r.dod_id,
    traceQuote: r.trace_quote,
    anchor: r.anchor,
    status: normalizeTraceStatus(r.status),
  }));
  const msnId = (data.msn_id ?? data.msnId)!;
  const interrogation = yield* parseInterrogationRows(data.interrogation ?? []);
  return {
    msnId,
    skillKey: data.skill_key,
    gate: {
      command: data.gate_command,
      successSubstring: data.gate_success_substring ?? null,
      adapter: data.gate_adapter ?? DEFAULT_GATE_ADAPTER,
    },
    virtualCapture: data.virtual_capture === true,
    traceRows,
    interrogation,
    interrogationSha256: data.interrogation_sha256 ?? null,
    declaredPaths: data.declared_paths ?? [],
    dependsOn: data.depends_on ?? [],
    ...(yield* parseContractBlock(absPath, data)),
    rawPath: absPath,
  };
  });
}

/** Mission errors: the schema, contract and gate refusals, and file reads (MSN-0458). */
type MissionRead<A> = Effect.Effect<A, FsError | Refusal, FsService>;

export function validateYamlMission(root: string, filePath: string, body: string): MissionRead<ParsedMission> {
  return Effect.gen(function* () {
    yield* ensureMissionSchemaFileExists(root);
    // A mission that is not YAML stays the parser's own error (a defect), as it was.
    const data = yield* Effect.sync(() => YAML.parse(body) as unknown);
    yield* assertMissionSchemaValid(root, data, filePath);
    return yield* parsedMissionFromYaml(filePath, data as YamlMission);
  });
}

export function parseMissionFile(root: string, filePath: string): MissionRead<ParsedMission> {
  return Effect.gen(function* () {
    const fsys = yield* FsService;
    const absolute = path.isAbsolute(filePath) ? filePath : path.join(root, filePath);
    return yield* parseMissionBody(root, absolute, yield* fsys.readText(absolute));
  });
}

/** A mission's text, from the working tree or from a commit. */
export function parseMissionBody(root: string, absolute: string, body: string): MissionRead<ParsedMission> {
  return Effect.gen(function* () {
    const ext = path.extname(absolute).toLowerCase();
    const mission = ext === ".yaml" || ext === ".yml" ? yield* validateYamlMission(root, absolute, body) : parseMarkdownMission(absolute, body);
    const proofMsn = extractMsnIdFromMissionBody(body, ext);
    return proofMsn ? { ...mission, msnId: proofMsn } : mission;
  });
}

export function assertMissionGatePresent(mission: ParsedMission): Effect.Effect<void, Refusal> {
  if (!mission.gate?.command?.trim()) {
    return Effect.fail(
      refusal(GXT_ERROR.MISSION_UNSTAMPED, `${CLI_NAME} verify: MISSION_NO_GATE — no deterministic gate (Command) found in ${mission.rawPath}`, {
        hint: hintMissionNoGate(mission.rawPath),
      }),
    );
  }
  return assertTypedAdapterSingleCommand(mission.gate.adapter, mission.gate.command);
}
