/**
 * The relay to the admission broker (issue #356, MSN-0394): gantry's MCP server, which runs outside the harness
 * sandbox, forwards one broker message to the socket named by `GANTRY_BROKER_SOCKET` (`gantry admission launch` sets
 * it) and returns the broker's answer verbatim.
 *
 * The relay is a client of the broker's own socket, nothing more: one message per connection, serialized as one JSON
 * line (JSON never carries a raw newline, so a message cannot smuggle a second one), and the broker applies its
 * framing, size bound, deadline, denial budget and journal-before-effect exactly as for any other client. The relay
 * holds no permit and decides nothing. Without a reachable broker it fails closed: no fallback, no retry.
 *
 * The socket must be the one this repository's `broker.json` records, written by a broker that still runs: an MCP
 * config's `env`, which an agent may be able to edit, cannot point the relay at another same-user socket. The answer is
 * still advisory to the agent; the broker's journal is the authority for what was decided and done.
 *
 * Why not an fd into the sandbox (owner decision 2026-11-17): no inherited fd reaches a sandboxed command or a Claude
 * Code MCP server (srt passes only stdio; Node marks inherited fds close-on-exec). See ADR-0063, "Broker transport".
 *
 * MSN-0453 (#400 S3.4a): an Effect. The socket is checked through FsService (lstat: kind and owner), the repository
 * through GitService; the send stays the S2.6 client's. It never fails: every problem is `unavailable`.
 */
import path from "node:path";
import { Cause, Effect } from "effect";
import { FsService, GitService } from "#git/services.js";
import { sendBrokerRaw } from "./client.js";
import { recordedBrokerProblem } from "./serve.js";

export type AdmissionRelayResult =
  | { status: "answered"; response: unknown }
  | { status: "unavailable"; code: "ADMISSION_BROKER_UNAVAILABLE"; message: string };

const RELAY_TIMEOUT_MS = 90_000;

const unavailable = (message: string): AdmissionRelayResult => ({ status: "unavailable", code: "ADMISSION_BROKER_UNAVAILABLE", message });

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String((err as { message?: unknown }).message ?? err));

/** The broker socket from the environment: an absolute path to a socket owned by this user and recorded for `root`, or why not. */
function relaySocket(env: NodeJS.ProcessEnv, root: string | undefined): Effect.Effect<{ socket: string } | { problem: string }, never, FsService | GitService> {
  return Effect.gen(function* () {
    const socket = env.GANTRY_BROKER_SOCKET?.trim();
    if (!socket) return { problem: "GANTRY_BROKER_SOCKET is not set: no admission broker serves this session (start the harness with gantry admission launch)" };
    if (!path.isAbsolute(socket)) return { problem: "GANTRY_BROKER_SOCKET must be an absolute path" };
    // eslint-disable-next-line no-restricted-syntax -- refusal-ok: a socket that cannot be checked is no socket, as the caught lstatSync was in 4.x
    const st = yield* Effect.orElseSucceed((yield* FsService).info(socket), () => null);
    if (st === null) return { problem: `no admission broker socket at ${socket}` };
    if (st.kind !== "socket") return { problem: `${socket} is not a socket` };
    if (st.uid !== process.getuid?.()) return { problem: `${socket} is not owned by this user` };
    const repo = root === undefined ? yield* Effect.result((yield* GitService).repoRoot(process.cwd())) : null; // eslint-disable-line no-restricted-syntax -- refusal-ok: no repository is the relay's problem text, as in 4.x
    if (repo?._tag === "Failure") return { problem: `no repository to check the broker against: ${repo.failure.message}` };
    const at = root ?? (repo?._tag === "Success" ? repo.success : process.cwd());
    const checked = recordedBrokerProblem(at, socket, env).pipe(
      // eslint-disable-next-line no-restricted-syntax -- refusal-ok: a record that cannot be read is the relay's problem text, as the catch was in 4.x
      Effect.catchCause((cause) => (Cause.hasInterruptsOnly(cause) ? Effect.interrupt : Effect.succeed(`no repository to check the broker against: ${messageOf(Cause.squash(cause))}`))),
    );
    const problem = yield* checked;
    return problem === null ? { socket } : { problem };
  });
}

/** Forward one message to the broker and return its answer, or `unavailable` (never a guess). */
export function relayAdmissionMessage(
  message: unknown,
  opts: { env?: NodeJS.ProcessEnv; root?: string; timeoutMs?: number } = {},
): Effect.Effect<AdmissionRelayResult, never, FsService | GitService> {
  return Effect.gen(function* () {
    const target = yield* relaySocket(opts.env ?? process.env, opts.root);
    if ("problem" in target) return unavailable(target.problem);
    // eslint-disable-next-line no-restricted-syntax -- refusal-ok: a broker that does not answer is unavailable, as the caught rejection was in 4.x
    const sent = yield* Effect.result(sendBrokerRaw(target.socket, `${JSON.stringify(message)}\n`, opts.timeoutMs ?? RELAY_TIMEOUT_MS));
    if (sent._tag === "Failure") return unavailable(`the admission broker at ${target.socket} did not answer: ${messageOf(sent.failure)}`);
    const line = sent.success.split("\n", 1)[0] ?? "";
    try {
      return { status: "answered", response: JSON.parse(line) as unknown } as const;
    } catch {
      return unavailable(`the admission broker at ${target.socket} closed without an answer`);
    }
  });
}
