/** What tests need to talk to a broker: requests from a `prepare` template, and one message with a JSON answer. */
import crypto from "node:crypto";
import fs from "node:fs";
import { Effect } from "effect";
import { admissionDigest } from "#core/admission.js";
import type { RequestTemplate } from "#missions/admission/broker.js";
import { sendBrokerRaw } from "#missions/admission/client.js";

/** A canonical path and its POSIX identity (device, inode), as a request's `resourceIdentity` binds them. */
export function posixFileRef(p: string): { path: string; identity: { scheme: "posix"; device: string; inode: string } } {
  const real = fs.realpathSync(p);
  const st = fs.statSync(real, { bigint: true });
  return { path: real, identity: { scheme: "posix", device: String(st.dev), inode: String(st.ino) } };
}

export const sha256File = (p: string): string => crypto.createHash("sha256").update(fs.readFileSync(p)).digest("hex");

/** A request from the broker's template: the client adds only the resource and the digest of its raw arguments. */
export function buildAdmissionRequest(template: RequestTemplate, resourceIdentity: unknown, args: unknown): Record<string, unknown> {
  return { ...template, resourceIdentity, argsDigest: admissionDigest(args) };
}

/** Send one message (one JSON line) and read the one-line answer. */
export const sendBrokerMessage = (socketPath: string, message: unknown, timeoutMs = 30_000): Effect.Effect<unknown, Error> =>
  Effect.map(sendBrokerRaw(socketPath, `${JSON.stringify(message)}\n`, timeoutMs), (text) => JSON.parse(text) as unknown);
