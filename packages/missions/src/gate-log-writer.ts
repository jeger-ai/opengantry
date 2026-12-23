// MSN-0452 (#400 S3.3b): the gate log through FsService, read tail-capped; a log that cannot be read is empty text.
import path from "node:path";
import { Effect } from "effect";
import { type FsError, FsService } from "#git/services.js";
import { MAX_IO_BUFFER_BYTES } from "./gate.js";

export const REL_GATE_LOGS_DIR = ".gitagent/tmp/gate-logs" as const;

function gateLogRelPath(msnId: string): string {
  const safe = msnId.replace(/[^A-Za-z0-9-]/g, "_");
  return `${REL_GATE_LOGS_DIR}/${safe}.last.log`;
}

export function ensureGateLogPath(root: string, msnId: string): Effect.Effect<{ abs: string; rel: string }, FsError, FsService> {
  const rel = gateLogRelPath(msnId);
  return Effect.as(Effect.flatMap(Effect.service(FsService), (fs) => fs.makeDirectory(path.join(root, REL_GATE_LOGS_DIR))), {
    abs: path.join(root, rel),
    rel: rel.replace(/\\/g, "/"),
  });
}

/** Read an absolute gate log; tail-capped at MAX_IO_BUFFER_BYTES to avoid V8 OOM. */
export function readGateLogAbs(absPath: string): Effect.Effect<string, never, FsService> {
  return Effect.flatMap(Effect.service(FsService), (fs) => fs.readTail(absPath, MAX_IO_BUFFER_BYTES)).pipe(
    Effect.map((b) => Buffer.from(b.buffer, b.byteOffset, b.byteLength).toString("utf8")),
    // eslint-disable-next-line no-restricted-syntax -- refusal-ok: a gate log that cannot be read is empty text, as in 4.x
    Effect.catch(() => Effect.succeed("")),
  );
}

/** Read gate log from disk; tail-capped at MAX_IO_BUFFER_BYTES to avoid V8 OOM. */
export function readGateLogText(root: string, gateLogRel: string | undefined): Effect.Effect<string, never, FsService> {
  if (!gateLogRel) return Effect.succeed("");
  return readGateLogAbs(path.join(root, gateLogRel));
}
