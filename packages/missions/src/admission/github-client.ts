/**
 * A small typed GitHub REST client for the host brokers (issue #356, owner decision Q7). It knows exactly three calls:
 * the installation-token exchange, the pulls list for one head and base, and pull request create. Nothing else.
 *
 * A token goes only into the `Authorization` header of a request to the configured API base URL. Redirects are refused
 * (`redirect: "error"`), so the header is never replayed to another host, and errors carry the status and GitHub's
 * message only, never a header or a token.
 *
 * MSN-0454 (#400 S3.4b): the calls are Effects; `fetch` stays the network client (the G7 exception). Their failures are
 * tagged errors, not refusals (owner decision): `GitHubAmbiguous` (with its ambiguity) and `GitHubRefused` (with the
 * status and GitHub's message), which host dispatch turns into outcomes; neither reaches the CLI.
 */
import { Data, Effect, Option, Schema } from "effect";
import type { SecretToken } from "./host-credentials.js";

const DEFAULT_TIMEOUT_MS = 30_000;
const API_VERSION = "2022-11-28";
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
/** The pulls list page size; a full page is refused as ambiguous (`listPulls`). */
const PULLS_PER_PAGE = 100;

/** A request that reached no definite answer: the effect may or may not have happened. */
export class GitHubAmbiguous extends Data.TaggedError("GitHubAmbiguous")<{ readonly message: string; readonly ambiguity: "timeout" | "lost-acknowledgement" }> {}

/** A definite answer that is not success (4xx): GitHub refused, nothing changed. */
export class GitHubRefused extends Data.TaggedError("GitHubRefused")<{ readonly message: string; readonly status: number; readonly githubMessage: string }> {}

export type GitHubError = GitHubAmbiguous | GitHubRefused;
type GitHub<A> = Effect.Effect<A, GitHubError>;

const ambiguous = (message: string, ambiguity: "timeout" | "lost-acknowledgement" = "lost-acknowledgement") => new GitHubAmbiguous({ message, ambiguity });

// MSN-0440 (S2.8): Effect Schema. GitHub's answers carry many more keys; they are ignored and dropped, as zod's
// default object did.
const pullSchema = Schema.Struct({
  number: Schema.Number.check(Schema.isInt(), Schema.isGreaterThan(0)),
  html_url: Schema.String.check(Schema.isMaxLength(512)),
  state: Schema.String.check(Schema.isMaxLength(16)),
  title: Schema.String.check(Schema.isMaxLength(1024)),
  body: Schema.optional(Schema.NullOr(Schema.String.check(Schema.isMaxLength(262_144)))),
  merged_at: Schema.optional(Schema.NullOr(Schema.String.check(Schema.isMaxLength(64)))),
});
export type GitHubPull = typeof pullSchema.Type;

const installationTokenSchema = Schema.Struct({
  token: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(512)),
  expires_at: Schema.String.check(Schema.isMaxLength(64)),
  permissions: Schema.optional(Schema.Record(Schema.String, Schema.String)),
});

/** The decoded answer, or null when it does not match. */
// eslint-disable-next-line no-restricted-syntax -- refusal-ok: a malformed answer is the caller's GitHub error, not a refusal
const answer = <S extends Schema.ConstraintDecoder<unknown>>(schema: S, body: unknown): S["Type"] | null => Option.getOrNull(Schema.decodeUnknownOption(schema)(body));

interface GitHubClientOptions {
  apiBaseUrl: string;
  timeoutMs?: number;
}

function messageOf(text: string): string {
  try {
    const v = JSON.parse(text) as { message?: unknown; errors?: { message?: unknown }[] };
    const errs = Array.isArray(v.errors) ? v.errors.map((e) => (typeof e?.message === "string" ? e.message : "")).filter(Boolean) : [];
    return [typeof v.message === "string" ? v.message : "", ...errs].filter(Boolean).join(": ").slice(0, 300);
  } catch {
    return "";
  }
}

/**
 * The body as text, read chunk by chunk and abandoned (the stream cancelled) as soon as it passes `limit` bytes, so an
 * oversized answer is never held whole in memory. `null`: over the limit.
 */
async function readBounded(res: Response, limit: number): Promise<string | null> {
  if (res.body === null) return "";
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

export class GitHubClient {
  constructor(private readonly opts: GitHubClientOptions) {}

  /**
   * One request. 2xx returns the parsed body; 4xx is a definite refusal; 5xx, a network error, a timeout or an
   * unreadable answer is ambiguous (`GitHubAmbiguous`) for a mutation, which the caller records as `unknown`.
   */
  private request(method: "GET" | "POST", pathAndQuery: string, authorization: string, body?: unknown): GitHub<unknown> {
    // The base may carry a path (`https://<host>/api/v3` on GitHub Enterprise Server); every request path is joined below it.
    const url = `${this.opts.apiBaseUrl.replace(/\/+$/, "")}${pathAndQuery}`;
    const where = `${method} ${pathAndQuery}`;
    const timeoutMs = this.opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    return Effect.gen(function* () {
      const res = yield* Effect.tryPromise({
        try: () =>
          fetch(url, {
            method,
            redirect: "error",
            signal: AbortSignal.timeout(timeoutMs),
            headers: {
              accept: "application/vnd.github+json",
              authorization,
              "x-github-api-version": API_VERSION,
              "user-agent": "opengantry-admission-broker",
              ...(body === undefined ? {} : { "content-type": "application/json" }),
            },
            ...(body === undefined ? {} : { body: JSON.stringify(body) }),
          }),
        catch: (err) => {
          const timedOut = err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError");
          return ambiguous(`${where}: ${timedOut ? "timed out" : "no answer"}`, timedOut ? "timeout" : "lost-acknowledgement");
        },
      });
      const text = yield* Effect.tryPromise({ try: () => readBounded(res, MAX_RESPONSE_BYTES), catch: () => ambiguous(`${where}: the answer could not be read`) });
      // Whatever its status, an answer over the limit was not read: for a create that is no proof either way (`unknown`).
      if (text === null) return yield* Effect.fail(ambiguous(`${where}: the answer is too large (over ${MAX_RESPONSE_BYTES} bytes)`));
      if (res.status >= 400 && res.status < 500) {
        const msg = messageOf(text);
        return yield* Effect.fail(new GitHubRefused({ message: `${where}: HTTP ${res.status}${msg ? ` (${msg})` : ""}`, status: res.status, githubMessage: msg }));
      }
      if (res.status < 200 || res.status >= 300) return yield* Effect.fail(ambiguous(`${where}: HTTP ${res.status}`));
      return yield* Effect.try({ try: () => JSON.parse(text) as unknown, catch: () => ambiguous(`${where}: the answer is not JSON`) });
    });
  }

  /** `POST /app/installations/{id}/access_tokens`, authenticated by the App's JWT, for one repository and these permissions. */
  createInstallationToken(jwt: string, installationId: string, repositoryName: string, permissions: Record<string, string>): GitHub<typeof installationTokenSchema.Type> {
    return Effect.flatMap(this.request("POST", `/app/installations/${encodeURIComponent(installationId)}/access_tokens`, `Bearer ${jwt}`, { repositories: [repositoryName], permissions }), (body) => {
      const parsed = answer(installationTokenSchema, body);
      return parsed === null ? Effect.fail(new GitHubRefused({ message: "the installation token answer is malformed", status: 0, githubMessage: "" })) : Effect.succeed(parsed);
    });
  }

  /**
   * `GET /repos/{owner}/{repo}/pulls?head=owner:head&base=base&state=<state>`. `open` before a create; `all` when
   * reconciling, since the pull request may have been merged or closed since the create's answer was lost.
   *
   * One page only: a full page (`per_page` results) may hide more on the next, so it is refused as ambiguous rather
   * than read as the whole answer (the floor and the matches would then be wrong).
   */
  listPulls(token: SecretToken, repository: string, head: string, base: string, state: "open" | "all"): GitHub<GitHubPull[]> {
    const [owner] = repository.split("/");
    const q = new URLSearchParams({ head: `${owner}:${head}`, base, state, per_page: String(PULLS_PER_PAGE) });
    return Effect.flatMap(this.request("GET", `/repos/${repository}/pulls?${q.toString()}`, `Bearer ${token.reveal()}`), (body) => {
      const parsed = answer(Schema.Array(pullSchema).check(Schema.isMaxLength(PULLS_PER_PAGE)), body);
      if (parsed === null) return Effect.fail(ambiguous("the pulls list is malformed"));
      if (parsed.length === PULLS_PER_PAGE) return Effect.fail(ambiguous(`the pulls list for ${head} -> ${base} filled one page (${PULLS_PER_PAGE}); more may exist, so the answer is ambiguous`));
      return Effect.succeed([...parsed]);
    });
  }

  /** `POST /repos/{owner}/{repo}/pulls`. */
  createPull(token: SecretToken, repository: string, pull: { head: string; base: string; title: string; body: string }): GitHub<GitHubPull> {
    return Effect.flatMap(this.request("POST", `/repos/${repository}/pulls`, `Bearer ${token.reveal()}`, { head: pull.head, base: pull.base, title: pull.title, body: pull.body }), (body) => {
      const parsed = answer(pullSchema, body);
      return parsed === null ? Effect.fail(ambiguous("the created pull request answer is malformed")) : Effect.succeed(parsed);
    });
  }
}
