// MSN-0411 probe (core): Schema decoding, a Data.TaggedError refusal carrying gxtCode and exitCode, a pure Effect and
// JSON Schema generation. Core stays I/O-free (ADR-0064 amendment of ADR-0054): pure `effect` modules only.
import { Data, Effect, Schema } from "effect";

export const MissionHead = Schema.Struct({
  msn_id: Schema.String,
  skill_key: Schema.String,
  trace_rows: Schema.Array(Schema.String),
  gate_command: Schema.optional(Schema.String),
});
export type MissionHead = typeof MissionHead.Type;

export class MissionRefusal extends Data.TaggedError("MissionRefusal")<{
  readonly gxtCode: string;
  readonly message: string;
  readonly hint?: string;
  readonly exitCode: number;
}> {}

export const decodeMissionHead = (input: unknown): Effect.Effect<MissionHead, MissionRefusal> =>
  Schema.decodeUnknownEffect(MissionHead)(input).pipe(
    Effect.mapError(
      (issue) => new MissionRefusal({ gxtCode: "GXT_MISSION_INVALID", message: String(issue), exitCode: 1 }),
    ),
  );

export const traceCount = (head: MissionHead): Effect.Effect<number> => Effect.succeed(head.trace_rows.length);

export const missionHeadJsonSchema = Schema.toJsonSchemaDocument(MissionHead);

export const refusalTag: "MissionRefusal" = new MissionRefusal({ gxtCode: "GXT_X", message: "m", exitCode: 2 })._tag;
