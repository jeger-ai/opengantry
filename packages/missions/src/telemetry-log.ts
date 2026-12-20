// MSN-0463 (#400 S3.7c): the flight telemetry writer over FsService's append handle. The handle opens with
// O_NOFOLLOW (a symlinked EXECUTOR_LOG is refused) and is closed when the caller's scope closes.
import path from "node:path";
import crypto from "node:crypto";
import { Clock, Effect, type Scope } from "effect";
import { type AppendHandle, type FsError, FsService } from "#git/services.js";

interface TelemetryContext {
  flight_id: string;
  msn_id: string;
  mission_file: string;
  skill_key: string;
  worker_command: string[];
}

interface TelemetryEvent {
  type: string;
  v: 1;
  ts: string;
  flight_id: string;
  msn_id: string;
  mission_file: string;
  [key: string]: unknown;
}

export interface TelemetryWriter {
  logEvent: (event: Omit<TelemetryEvent, "v" | "ts" | "flight_id" | "msn_id" | "mission_file">) => Effect.Effect<void, FsError>;
  close: Effect.Effect<void, FsError>;
}

function lineHash(s: string): string {
  return crypto.createHash("sha256").update(s).digest("hex");
}

/** One line, written whole: a short write continues from where it stopped. */
function writeLine(handle: AppendHandle, line: string): Effect.Effect<void, FsError> {
  const bytes = new TextEncoder().encode(`${line}\n`);
  return Effect.gen(function* () {
    for (let at = 0; at < bytes.length; ) at += yield* handle.write(bytes, at);
  });
}

/**
 * Open EXECUTOR_LOG for a flight: a fresh log (truncated, with its title) or appended to, then the flight heading and
 * the opening of the jsonl block. Each event is one hashed line with its time from Clock; close ends the block.
 */
export function createTelemetryWriter(
  executorLogPath: string,
  context: TelemetryContext,
  append: boolean,
): Effect.Effect<TelemetryWriter, FsError, FsService | Scope.Scope> {
  return Effect.gen(function* () {
    const fsys = yield* FsService;
    yield* fsys.makeDirectory(path.dirname(executorLogPath));
    const handle = yield* fsys.openAppendScoped(executorLogPath, { mode: 0o644 });
    if (!append) {
      yield* handle.truncate(0);
      yield* writeLine(handle, "# EXECUTOR_LOG");
    }
    yield* writeLine(handle, "");
    yield* writeLine(handle, `## Flight ${context.msn_id || "(no-msn)"} / ${context.flight_id}`);
    yield* writeLine(handle, "");
    yield* writeLine(handle, "```jsonl");
    return {
      logEvent: (event) =>
        Effect.gen(function* () {
          const payload = {
            v: 1,
            ts: new Date(yield* Clock.currentTimeMillis).toISOString(),
            flight_id: context.flight_id,
            msn_id: context.msn_id,
            mission_file: context.mission_file,
            ...event,
          } as TelemetryEvent;
          yield* writeLine(handle, JSON.stringify({ ...payload, line_sha256: lineHash(JSON.stringify(payload)) }));
        }),
      close: writeLine(handle, "```"),
    };
  });
}
