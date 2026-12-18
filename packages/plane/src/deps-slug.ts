// MSN-0447 (#400 S3.1b): the dependency identifiers as Effects; an unsafe one refuses with GXT_DEPENDENCY_UNFETCHED.
import { Effect } from "effect";
import { GXT_ERROR } from "#core/error-codes.js";
import { type RefusalOf, refusal } from "#core/refusal.js";

const SAFE_SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const SAFE_DEPS_REF = /^refs\/gxt\/deps\/[a-z0-9]+(?:-[a-z0-9]+)*$/;
const SAFE_SRC_REF = /^refs\/[A-Za-z0-9._/-]+$/;
const SAFE_HTTPS_GIT = /^https:\/\/[a-z0-9.-]+(?:\/[a-z0-9._-]+)+\.git$/;
const SAFE_SSH_GIT = /^git@[a-z0-9.-]+:[a-z0-9._/-]+(?:\.git)?$/;
const SAFE_LOCAL_GIT = /^\/[A-Za-z0-9._/-]+$/;

/** host/owner/repo, lowercased: the https:// or git@host: prefix and .git are stripped. */
function canonicalRepo(raw: string): string {
  const id = raw.trim().toLowerCase();
  const hostPath = id.startsWith("git@") && id.includes(":") ? id.slice(4).replace(":", "/") : id.replace(/^https?:\/\//, "");
  return hostPath.replace(/\.git$/, "");
}

type Unsafe = RefusalOf<typeof GXT_ERROR.DEPENDENCY_UNFETCHED>;

function rejectRepo(repo: string, detail: string): Effect.Effect<never, Unsafe> {
  return Effect.fail(
    refusal(GXT_ERROR.DEPENDENCY_UNFETCHED, `gantry deps: unsafe repository identifier ${JSON.stringify(repo)} (${detail})`, {
      hint: "use host/owner/repo or an https/ssh/local git URL without shell metacharacters",
    }),
  );
}

function allow(value: string, re: RegExp, repo: string, detail: string): Effect.Effect<string, Unsafe> {
  return re.test(value) ? Effect.succeed(value) : rejectRepo(repo, detail);
}

export function depsSlug(repo: string): Effect.Effect<string, Unsafe> {
  const slug = canonicalRepo(repo)
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
  return allow(slug, SAFE_SLUG, repo, "slug");
}

export function depsRefForRepo(repo: string): Effect.Effect<string, Unsafe> {
  return Effect.flatMap(depsSlug(repo), (slug) => allow(`refs/gxt/deps/${slug}`, SAFE_DEPS_REF, repo, "dest ref"));
}

export function gitUrlForRepo(repo: string): Effect.Effect<string, Unsafe> {
  const raw = repo.trim();
  const url =
    raw.includes("://") || raw.startsWith("git@") || raw.startsWith("/")
      ? raw
      : `https://${canonicalRepo(raw)}.git`;
  return SAFE_HTTPS_GIT.test(url) || SAFE_SSH_GIT.test(url) || SAFE_LOCAL_GIT.test(url) ? Effect.succeed(url) : rejectRepo(repo, "url");
}

export function assertSafeFetchRef(ref: string): Effect.Effect<string, Unsafe> {
  return !SAFE_SRC_REF.test(ref) || ref.includes("..")
    ? Effect.fail(refusal(GXT_ERROR.DEPENDENCY_UNFETCHED, `gantry deps: unsafe git ref ${JSON.stringify(ref)}`, { hint: "depends_on.ref must be a refs/ path without .." }))
    : Effect.succeed(ref);
}
