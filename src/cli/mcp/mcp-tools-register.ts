// MSN-0441 (#400 S2.8b, P2''): the GXT tools on Effect Schema behind the SDK's low-level Server. Unknown argument keys are
// ignored, as zod's default object did; tools/list is equivalent to the zod one (src/cli/tests/mcp-server.test.ts).
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { CallToolRequestSchema, type CallToolResult, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { Effect, FiberSet, Result, Schema, type Scope, Semaphore, type Types } from "effect";
import { errorMessage } from "#core/user-error.js";
import { type CommandEnv, settled } from "../output/command-boundary.js";
import type { McpTool } from "./mcp-governance-shared.js";
import { formatSchemaProblems, schemaProblems } from "#core/schemas/issues.js";
import { INTERROGATION_FINDING_KINDS } from "#core/interrogation.js";
import { handleCheckSignature } from "./mcp-check-signature.js";
import { handleDraftLegislation } from "./mcp-draft-legislation.js";
import { handleProposeContract } from "./mcp-propose-contract.js";
import { handleInterrogate } from "./mcp-interrogate.js";
import { handleExecuteLegislation } from "./mcp-execute-legislation.js";
import {
  handleLastError,
  handlePinMission,
  handleResolveMission,
  handleRuntimeEnv,
  handleRuntimeExec,
  handleVerify,
} from "./mcp-runtime.js";
import { handleDoctor } from "./mcp-doctor.js";
import { relayAdmissionMessage } from "#missions/admission/relay.js";
import { GATE_ADAPTER_IDS } from "#core/gate-adapter.js";

const str = Schema.String;
const described = <S extends Schema.Top>(schema: S, description: string): S => schema.annotate({ description }) as S;
const optional = <S extends Schema.Top>(schema: S, description?: string) => Schema.optionalKey(description === undefined ? schema : described(schema, description));
const strings = Schema.Array(str);
const flag = Schema.Boolean;

const interrogationRowSchema = Schema.Struct({
  finding_id: str,
  kind: Schema.Literals(INTERROGATION_FINDING_KINDS),
  question: str,
  hypothesis: str,
  operator_answer: described(str, "Quoted verbatim from operator — never fabricated"),
  adr_refs: optional(strings),
});

const missionContractSchema = Schema.Struct({
  tmvc_roots: optional(strings),
  forbidden_zones: optional(strings),
  allowed_imports: optional(strings),
  banned_imports: optional(strings),
  allow_dynamic_specifiers: optional(flag),
  strict_relative_imports: optional(flag),
});

const gateAdapterSchema = optional(
  Schema.Literals(GATE_ADAPTER_IDS),
  "Explicit gate output parser (ADR-0041): generic (default) | eslint (gate must run eslint --format json) | tsc.",
);

interface GxtTool {
  readonly name: string;
  readonly description: string;
  readonly input: Schema.ConstraintDecoder<unknown>;
  readonly handler: (args: never) => McpTool<unknown>;
  /** Runs a command or waits for the broker: beside the other calls. The rest run one at a time, in the order they came. */
  readonly runs?: "command" | "request";
}
/** The GXT tools; row() checks each handler against its schema's decoded input, and results return as JSON text. */
const row = <F extends Schema.Struct.Fields>(t: { name: string; description: string; schema: F; handler: (args: Types.DeepMutable<Schema.Struct<F>["Type"]>) => McpTool<unknown>; runs?: GxtTool["runs"] }): GxtTool =>
  ({ name: t.name, description: t.description, input: Schema.Struct(t.schema) as unknown as Schema.ConstraintDecoder<unknown>, handler: t.handler as (args: never) => McpTool<unknown>, runs: t.runs });
const GXT_TOOLS = [
  row({
    name: "gxt_interrogate",
    description:
      "Deterministic gap analysis before legislation. Returns one next_question (halt) or clear with interrogation_sha256. Do not fabricate operator_answer — quote operator chat verbatim.",
    schema: {
      intent: described(str, "Planner intent summary"),
      msn_id: described(str, "Mission id advisory label, e.g. MSN-0149"),
      skill_key: optional(str, "Manifest skill key (default gantry)"),
      gate_command: optional(str, "Proposed gate command"),
      gate_success_substring: optional(str, "Proposed gate success substring"),
      paths: optional(strings, "Declared paths for boundary analysis"),
      interrogation: optional(Schema.Array(interrogationRowSchema), "Accumulated operator answers"),
    },
    handler: handleInterrogate,
  }),
  row({
    name: "gxt_propose_contract",
    description:
      "Deterministically propose a mission contract from intent + repo (read-only). No LLM. Present the block to the operator, then pass the (possibly edited) contract to gxt_draft_legislation.",
    schema: {
      intent: described(str, "Planner intent / story"),
      skill_key: described(str, "Manifest skill key"),
      paths: optional(strings, "Declared path hints"),
    },
    handler: handleProposeContract,
  }),
  row({
    name: "gxt_draft_legislation",
    description:
      "Preview proposed mission law without writing files. Requires complete interrogation (server recomputes). Returns draft_token for gxt_execute_legislation after human chat approval. Never fabricate operator_answer.",
    schema: {
      title: described(str, "Concise summary of the proposed law"),
      msn_id: described(str, 'Mission id, e.g. "MSN-0010"'),
      skill_key: described(str, "Manifest skill key (e.g. gantry, ui, logic)"),
      gate_command: described(str, "Deterministic verification command"),
      gate_success_substring: optional(str, "Optional gate success substring"),
      gate_adapter: gateAdapterSchema,
      paths: optional(strings, "Declared paths for gap analysis"),
      interrogation: described(Schema.Array(interrogationRowSchema), "Complete interrogation answers for all findings"),
      contract: optional(missionContractSchema, "Optional Planner-sealed mission cage (ADR-0045)"),
    },
    handler: handleDraftLegislation,
  }),
  row({
    name: "gxt_execute_legislation",
    description: "Execute gantry legislate using a valid draft_token after explicit human chat approval.",
    schema: { draft_token: described(str, "Token from gxt_draft_legislation") },
    handler: (a: { draft_token: string }) => handleExecuteLegislation(a.draft_token),
  }),
  row({
    name: "gxt_check_signature",
    description: "Check whether Planner git signature exists for a mission file.",
    schema: { mission_file_path: described(str, "Repo-relative mission YAML path") },
    handler: (a: { mission_file_path: string }) => handleCheckSignature(a.mission_file_path),
  }),
  row({
    name: "gxt_pin_mission",
    description: "Pin active mission for runtime env and Cursor sessionStart hooks.",
    schema: { mission_file_path: described(str, "Repo-relative mission YAML path") },
    handler: (a: { mission_file_path: string }) => handlePinMission(a.mission_file_path),
  }),
  row({
    name: "gxt_runtime_env",
    description: "Return GXT runtime env payload for a mission (GXT_* variables).",
    schema: { mission_file_path: described(str, "Repo-relative mission path") },
    handler: (a: { mission_file_path: string }) => handleRuntimeEnv(a.mission_file_path),
  }),
  row({
    name: "gxt_verify",
    description: "Run gantry verify phases for a mission and return structured result.",
    schema: {
      mission_file_path: described(str, "Repo-relative mission path"),
      pre_push: optional(flag, "Use pre-push legislative stub semantics"),
      skip_stale_evidence: optional(flag, "Skip TMVC stale-evidence binding"),
      ci: optional(flag, "Authoritative CI mode (perimeter and interrogation fail closed)"),
    },
    handler: handleVerify,
    runs: "command",
  }),
  row({
    name: "gxt_runtime_exec",
    description: "Run executor command with mission env + forbidden-zone enforcement.",
    schema: {
      mission_file_path: described(str, "Repo-relative mission path"),
      command: described(strings, "Executor argv (after --)"),
      cwd: optional(str),
      timeout_ms: optional(Schema.Number.check(Schema.isInt(), Schema.isGreaterThan(0), Schema.isLessThanOrEqualTo(Number.MAX_SAFE_INTEGER))),
    },
    handler: handleRuntimeExec,
    runs: "command",
  }),
  row({
    name: "gxt_resolve_mission",
    description:
      "Resolve the active mission: an explicit path, GANTRY_MISSION, GANTRY_MISSION_FILE, the gantry mission pin file, then the legacy ACTIVE_MISSION files.",
    schema: { mission_file_path: optional(str, "Optional explicit mission path override") },
    handler: (a: { mission_file_path?: string }) => handleResolveMission(a.mission_file_path),
  }),
  row({
    name: "gxt_doctor",
    description: "Readiness check: manifest and skills sync, Planner identity, hooks, substrate version, law-file form. Read-only.",
    schema: {},
    handler: handleDoctor,
  }),
  row({
    name: "gxt_admission_request",
    description:
      "Send one message to this session's operation admission broker (GANTRY_BROKER_SOCKET, set by gantry admission launch) and return its answer: {type:'capabilities'}, {type:'prepare',kind}, or {type:'dispatch',request,args}. The broker decides and journals; fails closed when no broker serves the session.",
    schema: { message: described(Schema.Record(str, Schema.Unknown), "One broker message (opengantry admission broker protocol)") },
    // Forwards verbatim (MSN-0394): the broker, outside the sandbox, decides and journals; sandboxed commands have no broker access.
    handler: (a: { message: Record<string, unknown> }) => relayAdmissionMessage(a.message),
    runs: "request",
  }),
  row({
    name: "gxt_last_error",
    description: "Read machine-oriented remediation from GANTRY_LAST_ERROR_FILE.",
    schema: {},
    handler: handleLastError,
  }),
];

const TOOLS = new Map(GXT_TOOLS.map((t) => [t.name, t]));

/** The tools as tools/list lists them: each input as JSON Schema, generated from its Effect Schema (objects stay open). */
export function listGxtTools() {
  return GXT_TOOLS.map((t) => {
    const { schema } = Schema.toJsonSchemaDocument(t.input, { onExcessProperty: "ignore" });
    return { name: t.name, description: t.description, inputSchema: { ...(schema as Record<string, unknown>), type: "object" as const, $schema: "http://json-schema.org/draft-07/schema#" }, execution: { taskSupport: "forbidden" as const } };
  });
}

const failure = (text: string): CallToolResult => ({ content: [{ type: "text", text }], isError: true });

/**
 * One tools/call: decode the arguments, run the handler, return its result as JSON text. An unknown tool, arguments that
 * do not decode (the handler is not called) and a handler that fails are each an isError result (A2.16).
 */
export function callGxtTool(name: string, args: unknown): Effect.Effect<CallToolResult, never, CommandEnv> {
  const tool = TOOLS.get(name);
  if (tool === undefined) return Effect.succeed(failure(`MCP error -32602: Tool ${name} not found`));
  // The arguments as the wire carries them (an in-process caller's undefined values drop out, as JSON drops them).
  const input: unknown = JSON.parse(JSON.stringify(args ?? {}));
  // eslint-disable-next-line no-restricted-syntax -- refusal-ok: arguments that do not decode are the caller's isError result
  const decoded = Schema.decodeUnknownResult(tool.input)(input);
  if (Result.isFailure(decoded)) {
    return Effect.succeed(failure(`MCP error -32602: Input validation error: Invalid arguments for tool ${name}: ${formatSchemaProblems(schemaProblems(tool.input, input) ?? [])}`));
  }
  const called = Effect.suspend(() => tool.handler(decoded.success as never));
  return Effect.map(settled(called), (r) => (r.ok ? { content: [{ type: "text", text: JSON.stringify(r.value, null, 2) }] } : failure(errorMessage(r.error))));
}

export interface GxtMcpServer {
  readonly server: Server;
  /** The client is gone: stop the commands `gxt_verify` and `gxt_runtime_exec` run, let the other calls answer. */
  readonly disconnected: Effect.Effect<void>;
}

/**
 * The GXT MCP server: the SDK's low-level Server with the tools capability (A2.16b). Each call is a fiber of the scope, so
 * the command a tool runs is stopped when the client cancels the call and when the scope closes (MSN-0488, owner decision).
 */
export const gxtMcpServer = (version: string): Effect.Effect<GxtMcpServer, never, CommandEnv | Scope.Scope> =>
  Effect.gen(function* () {
    const commands = yield* FiberSet.make<CallToolResult>();
    const others = yield* FiberSet.make<CallToolResult>();
    const runCommand = yield* FiberSet.runtimePromise(commands)<CommandEnv>();
    const runOther = yield* FiberSet.runtimePromise(others)<CommandEnv>();
    const inOrder = yield* Semaphore.make(1);

    const server = new Server({ name: "opengantry-gxt", version }, { capabilities: { tools: {} } });
    server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: listGxtTools() }));
    server.setRequestHandler(CallToolRequestSchema, (request, { signal }) => {
      const call = callGxtTool(request.params.name, request.params.arguments);
      const runs = TOOLS.get(request.params.name)?.runs;
      if (runs === "command") return runCommand(call, { signal });
      return runOther(runs === "request" ? call : inOrder.withPermit(call), { signal });
    });
    return { server, disconnected: Effect.andThen(FiberSet.clear(commands), FiberSet.awaitEmpty(others)) };
  });
