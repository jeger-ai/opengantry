import { Data, Effect } from "effect";
import { CLI_NAME } from "#core/constants.js";
import type { FsError, FsService } from "#git/services.js";
import type { GXT_ERROR } from "#core/error-codes.js";
import type { RefusalOf } from "#core/refusal.js";
import { loadArchitectureCredential, type ArchitectureCredentialRecord } from "./architecture-credential.js";
import { loadArchitecturePointer, resolveArchitectureDiscoverySkill, type ArchitecturePointer } from "./architecture-pointer.js";

type ArchFetchStatus = "fetched" | "fallback";

interface ArchFetchResult {
  status: ArchFetchStatus;
  url?: string;
  body?: string;
  content_type?: string;
  status_code?: number;
  message: string;
  discovery_skill: string;
}

/** A fetch that did not answer (network error, oversized body); the result is the fallback with its message. */
export class ArchFetchFailed extends Data.TaggedError("ArchFetchFailed")<{ readonly message: string }> {}

export type HttpFetcher = (url: string, init?: RequestInit) => Effect.Effect<{ status: number; body: string; contentType: string | null }, ArchFetchFailed>;

const DEFAULT_MAX_BYTES = 2 * 1024 * 1024;
const TIMEOUT_MS = 30_000;

const defaultHttpFetcher: HttpFetcher = (url, init) =>
  Effect.tryPromise({
    try: async () => {
      // A redirect would carry the credential to another host. The timeout covers the body too.
      const response = await fetch(url, { ...init, redirect: "error", signal: AbortSignal.timeout(TIMEOUT_MS) });
      const chunks: Uint8Array[] = [];
      let size = 0;
      for await (const chunk of response.body ?? []) {
        if ((size += chunk.byteLength) > DEFAULT_MAX_BYTES) throw new Error(`response exceeds ${String(DEFAULT_MAX_BYTES)} byte limit`);
        chunks.push(chunk);
      }
      return { status: response.status, body: new TextDecoder("utf-8", { fatal: false }).decode(Buffer.concat(chunks)), contentType: response.headers.get("content-type") };
    },
    catch: (e) => new ArchFetchFailed({ message: e instanceof Error ? e.message : String(e) }),
  });

function isHttpUrl(location: string): boolean {
  return /^https?:\/\//i.test(location.trim());
}

export function buildAuthHeaders(credential: ArchitectureCredentialRecord): Record<string, string> {
  switch (credential.kind) {
    case "bearer":
      return { Authorization: `Bearer ${credential.values.token}` };
    case "api_key": {
      const header = credential.values.header_name ?? "X-API-Key";
      return { [header]: credential.values.api_key };
    }
    case "basic": {
      const encoded = Buffer.from(
        `${credential.values.username}:${credential.values.password}`,
        "utf8",
      ).toString("base64");
      return { Authorization: `Basic ${encoded}` };
    }
    case "custom":
      return { ...credential.values };
    default:
      return {};
  }
}

function fallbackResult(pointer: ArchitecturePointer, message: string): ArchFetchResult {
  const discovery = resolveArchitectureDiscoverySkill(pointer);
  return {
    status: "fallback",
    message: `${message} Follow ${discovery} for manual discovery.`,
    discovery_skill: discovery,
  };
}

interface FetchExternalArchitectureOptions {
  repoRoot: string;
  fetcher?: HttpFetcher;
}

/** Fetch the external architecture document the pointer names; every miss is the fallback result (MSN-0457: an Effect). */
export function fetchExternalArchitecture(
  options: FetchExternalArchitectureOptions,
): Effect.Effect<ArchFetchResult, RefusalOf<typeof GXT_ERROR.ARCH_POINTER_INVALID | typeof GXT_ERROR.ARCH_CREDENTIAL_INVALID | typeof GXT_ERROR.LAW_FILE_AMBIGUOUS> | FsError, FsService> {
  return Effect.gen(function* () {
    const pointer = yield* loadArchitecturePointer(options.repoRoot);
    const fetcher = options.fetcher ?? defaultHttpFetcher;

    if (pointer.kind !== "external") {
      return fallbackResult(pointer, `${CLI_NAME} arch fetch: pointer kind is ${pointer.kind}, not external.`);
    }
    if (!isHttpUrl(pointer.location)) {
      return fallbackResult(pointer, `${CLI_NAME} arch fetch: external location is not an http(s) URL (${pointer.location}).`);
    }

    const headers: Record<string, string> = { Accept: "text/plain, text/html, application/json" };
    const slot = pointer.access?.credential_slot;
    if (slot) {
      const cred = yield* loadArchitectureCredential(options.repoRoot, slot);
      if (!cred) return fallbackResult(pointer, `${CLI_NAME} arch fetch: credential slot ${slot} not configured — run gantry arch cred set.`);
      Object.assign(headers, buildAuthHeaders(cred));
    } else if (pointer.access?.required) {
      return fallbackResult(pointer, `${CLI_NAME} arch fetch: access.required but no credential_slot on pointer.`);
    }

    // eslint-disable-next-line no-restricted-syntax -- refusal-ok: a failed fetch is the fallback result
    const response = yield* Effect.result(fetcher(pointer.location, { headers, method: "GET" }));
    if (response._tag === "Failure") return fallbackResult(pointer, `${CLI_NAME} arch fetch failed: ${response.failure.message}.`);
    const { status, body, contentType } = response.success;
    if (status < 200 || status >= 300) return fallbackResult(pointer, `${CLI_NAME} arch fetch: HTTP ${String(status)} from ${pointer.location}.`);
    return {
      status: "fetched",
      url: pointer.location,
      body,
      content_type: contentType ?? undefined,
      status_code: status,
      message: `Fetched ${pointer.location}`,
      discovery_skill: resolveArchitectureDiscoverySkill(pointer),
    } satisfies ArchFetchResult;
  });
}
