/** A minimal client for the admission broker socket: it sends one message and holds nothing that authorizes. */
import type { Duplex } from "node:stream";
import { Effect } from "effect";
import { BrokerSocketLive } from "#git/broker-socket-live.js";
import { BrokerSocket } from "#git/services.js";

/**
 * Send raw bytes (tests send malformed and oversized input) and return the raw answer. The connection is scoped (S2.6):
 * it is destroyed when the exchange ends, answered, failed, timed out or interrupted. A connect failure fails with
 * SocketFailed, whose message is node's.
 */
export function sendBrokerRaw(socketPath: string, payload: string | Buffer, timeoutMs = 30_000): Effect.Effect<string, Error> {
  const exchangeScoped = Effect.gen(function* () {
    const socket = yield* (yield* BrokerSocket).connect(socketPath);
    // eslint-disable-next-line no-restricted-syntax -- refusal-ok: a broker that does not answer fails with its own error, as the timer did
    return yield* Effect.timeoutOrElse(exchange(socket, payload), { duration: timeoutMs, orElse: () => Effect.fail(new Error("broker did not answer in time")) });
  });
  return Effect.provide(Effect.scoped(exchangeScoped), BrokerSocketLive);
}

/** Write the payload, then read until the broker closes the connection. */
function exchange(sock: Duplex, payload: string | Buffer): Effect.Effect<string, Error> {
  return Effect.callback((resume) => {
    const chunks: Buffer[] = [];
    sock.on("data", (c: Buffer) => chunks.push(c));
    // The broker may close early on an oversized message after answering; keep what arrived.
    sock.on("error", (err) => chunks.length > 0 || resume(Effect.fail(err)));
    sock.on("close", () => resume(Effect.sync(() => Buffer.concat(chunks).toString("utf8"))));
    sock.end(payload);
  });
}
