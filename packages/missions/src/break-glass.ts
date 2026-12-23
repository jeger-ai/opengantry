import crypto from "node:crypto";
import { Cause, Clock, Effect } from "effect";
import { canonicalJson } from "#core/canonical-json.js";
import { CLI_NAME, REL_PLANNER_SIGNING_PUB } from "#core/constants.js";
import { GXT_ERROR } from "#core/error-codes.js";
import { EXIT_CODE } from "#core/exit-codes.js";
import { refusal, type RefusalOf } from "#core/refusal.js";
import { toPosixRel } from "#core/posix-path.js";
import { BYPASS_NOTE_NAMESPACE, bypassNoteVerdict } from "#core/trusted-automation.js";
import { sshSignWithGitKey } from "#git/receipt-signing.js";
import { type FsService, GitService, type ProcService } from "#git/services.js";
import { msnIdOrDefault, type ParsedMission } from "#core/mission-types.js";
import type { VerifyEvaluation } from "./mission-verify/options.js";
import { appendLedgerIfEnabled, ledgerFailureLine } from "./ledger/ledger-append.js";
import { trimmedOrNull } from "./git-io.js";

export const ENV_BYPASS_SECRET = "GANTRY_BYPASS_SECRET";
const REL_BYPASS_SHA256 = ".gitagent/foreman/BYPASS.sha256";
export const GXT_BYPASS_NOTES_REF = "refs/notes/gxt-bypass";

const MIN_REASON_LENGTH = 10;

interface BypassAuditPayload {
  v: 1;
  reason: string;
  ts: string;
  msn_id?: string;
  mission_file?: string;
}

function sha256Hex(value: string): string {
  return crypto.createHash("sha256").update(value, "utf8").digest("hex");
}

function timingSafeEqualHex(a: string, b: string): boolean {
  const aBuf = Buffer.from(a, "utf8");
  const bBuf = Buffer.from(b, "utf8");
  if (aBuf.length !== bBuf.length) return false;
  return crypto.timingSafeEqual(aBuf, bBuf);
}

type Refused = RefusalOf<typeof GXT_ERROR.BREAK_GLASS_REFUSED>;
/** Every break-glass failure refuses GXT_BREAK_GLASS_REFUSED at exit 1, as verify gave (MSN-0462 owner decision); the message keeps its legacy name. */
const refused = (message: string): Effect.Effect<never, Refused> =>
  Effect.fail(refusal(GXT_ERROR.BREAK_GLASS_REFUSED, `${CLI_NAME}: break-glass: ${message}`, { exitCode: EXIT_CODE.FAILURE }));

/** git's run as gitRun read it: a run that did not reach an exit is a failed one with its reason as stderr. */
function gitRun(root: string, args: string[]): Effect.Effect<{ ok: boolean; stdout: string; stderr: string }, never, GitService> {
  return Effect.flatMap(Effect.service(GitService), (git) =>
    // eslint-disable-next-line no-restricted-syntax -- refusal-ok: a broken git run reads as a failed one, as gitRun did
    Effect.orElseSucceed(git.run(root, args), () => ({ ok: false, stdout: "", stderr: "git did not run" })),
  );
}

const revParse = (root: string, ref: string) => Effect.map(gitRun(root, ["rev-parse", "--verify", `${ref}^{commit}`]), trimmedOrNull);

/** Local default branches; used only in a repository with no remote at all. */
const LOCAL_DEFAULT_REFS = ["refs/heads/main", "refs/heads/master"];
const SET_HEAD_HINT = "run: git fetch && git remote set-head origin --auto";

/** `tip` is the default branch commit itself: what CI's `base.sha` is when a pull request targets it. */
type AnchorBase = { ok: true; base: string; tip: string } | { ok: false; why: string };

/**
 * The trusted base for the anchor (MSN-0381): the merge-base of HEAD with the one default branch. With any remote, that
 * is refs/remotes/origin/HEAD and nothing else: a deleted or moved origin/main and a local main the agent committed to
 * never stand in for it. Only a repository without any remote uses local main or master (exactly one must exist). A
 * default branch without shared history refuses. Rewriting origin/HEAD itself is the disclosed local limit; CI decides.
 */
function breakGlassAnchorBase(repoRoot: string): Effect.Effect<AnchorBase, never, GitService> {
  return Effect.gen(function* () {
    const remotes = yield* gitRun(repoRoot, ["remote"]);
    if (!remotes.ok) return { ok: false, why: "not a git repository" };
    const resolves = (ref: string) => Effect.map(gitRun(repoRoot, ["rev-parse", "--verify", "-q", `${ref}^{commit}`]), (r) => r.ok);
    let ref: string;
    if (remotes.stdout.trim()) {
      ref = "refs/remotes/origin/HEAD";
      if (!(yield* resolves(ref))) return { ok: false, why: `a remote is configured but origin/HEAD does not resolve (${SET_HEAD_HINT})` };
    } else {
      const found = yield* Effect.filter(LOCAL_DEFAULT_REFS, resolves);
      if (found.length !== 1) {
        return { ok: false, why: found.length ? "main and master both exist, so the default branch is ambiguous" : "no remote and no local main or master" };
      }
      ref = found[0]!;
    }
    const short = ref.replace(/^refs\/(remotes|heads)\//, "");
    const mb = yield* gitRun(repoRoot, ["merge-base", "HEAD", ref]);
    const base = mb.ok ? mb.stdout.trim() : "";
    const tip = (yield* gitRun(repoRoot, ["rev-parse", "--verify", "-q", `${ref}^{commit}`])).stdout.trim();
    return base ? { ok: true, base, tip } : { ok: false, why: `HEAD shares no history with the default branch ${short}` };
  });
}

function parseAnchor(text: string): string | null {
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    if (/^[a-f0-9]{64}$/i.test(trimmed)) return trimmed.toLowerCase();
  }
  return null;
}

type BypassVerdict = { ok: true } | { ok: false; code: string; message: string };

/** Authorization against the anchor committed at the trusted base, never the working tree. Fails closed. */
export function bypassAuthorization(repoRoot: string): Effect.Effect<BypassVerdict, never, GitService> {
  return Effect.gen(function* () {
    const found = yield* breakGlassAnchorBase(repoRoot);
    if (!found.ok) {
      return { ok: false, code: "BYPASS_BASE_UNKNOWN", message: `no trusted base commit: ${found.why}; the ${REL_BYPASS_SHA256} anchor is read only from there.` };
    }
    const base = found.base;
    const blob = yield* gitRun(repoRoot, ["cat-file", "blob", `${base}:${REL_BYPASS_SHA256}`]);
    const anchor = blob.ok ? parseAnchor(blob.stdout) : null;
    if (!anchor) {
      return {
        ok: false,
        code: "BYPASS_NOT_CONFIGURED",
        message: `${REL_BYPASS_SHA256} has no SHA-256 anchor at the base commit ${base.slice(0, 12)}. Planner must commit an anchor of the team secret to the default branch.`,
      };
    }
    const secret = process.env[ENV_BYPASS_SECRET];
    if (!secret?.length) return { ok: false, code: "BYPASS_SECRET_MISSING", message: `Set ${ENV_BYPASS_SECRET} in the execution environment.` };
    if (!timingSafeEqualHex(sha256Hex(secret), anchor)) {
      return { ok: false, code: "BYPASS_SECRET_INVALID", message: `${ENV_BYPASS_SECRET} does not match ${REL_BYPASS_SHA256} at the base commit ${base.slice(0, 12)}.` };
    }
    return { ok: true } satisfies BypassVerdict;
  });
}

/** True when GANTRY_BYPASS_SECRET matches the BYPASS.sha256 anchor committed at the trusted base. */
export function isBypassSecretAuthorized(repoRoot: string): Effect.Effect<boolean, never, GitService> {
  return Effect.map(bypassAuthorization(repoRoot), (v) => v.ok);
}

function assertBypassSecretAuthorized(repoRoot: string): Effect.Effect<void, Refused, GitService> {
  return Effect.flatMap(bypassAuthorization(repoRoot), (verdict) => (verdict.ok ? Effect.void : refused(`${verdict.code} — ${verdict.message}`)));
}

function validateBreakGlassReason(reason: string | undefined): Effect.Effect<string, Refused> {
  const trimmed = reason?.trim() ?? "";
  if (trimmed.length < MIN_REASON_LENGTH) return refused(`REASON_REQUIRED — Provide --reason with at least ${String(MIN_REASON_LENGTH)} characters.`);
  return Effect.succeed(trimmed);
}

export function writeBypassGitNote(root: string, commit: string, payload: object): Effect.Effect<void, Refused, GitService> {
  return Effect.flatMap(gitRun(root, ["notes", `--ref=${GXT_BYPASS_NOTES_REF}`, "add", "-f", "-m", JSON.stringify(payload), commit]), (r) =>
    r.ok ? Effect.void : refused(`git notes add failed: ${r.stderr.trim() || "unknown"}`),
  );
}

function resolveAuditCommit(root: string, commit?: string): Effect.Effect<string, Refused, GitService> {
  return Effect.gen(function* () {
    if (commit?.trim()) {
      const sha = yield* revParse(root, commit);
      if (!sha) return yield* refused(`invalid --commit ${commit}`);
      return sha;
    }
    const sha = yield* revParse(root, "HEAD");
    if (!sha) return yield* refused("cannot resolve HEAD");
    return sha;
  });
}

/**
 * The version 2 note (MSN-0385): the audit payload bound to the commit and the signer, SSH-signed with the git signing
 * key over its canonical JSON. CI counts it only when the base commit's PLANNER.signing.pub lists that key for the
 * signer (bypassNoteVerdict). No signing key refuses: an unsigned note would never count.
 */
function signedBypassNote(root: string, commit: string, payload: BypassAuditPayload): Effect.Effect<Record<string, unknown>, Refused, GitService | FsService | ProcService> {
  return Effect.gen(function* () {
    const unavailable = (why: string) =>
      refused(`BYPASS_SIGNING_UNAVAILABLE — ${why}. CI counts a gxt-bypass note only when it is SSH-signed by a Planner key listed in ${REL_PLANNER_SIGNING_PUB}; or use --audit-commit.`);
    const signer = trimmedOrNull(yield* gitRun(root, ["config", "--get", "user.email"]));
    if (!signer) return yield* unavailable("git user.email is not set, and the note names its signer");
    const body = { ...payload, v: 2, commit, signer };
    // eslint-disable-next-line no-restricted-syntax -- refusal-ok: a temp file that cannot be written is a file error, thrown as fs did in 4.x
    const signature = yield* Effect.orDie(sshSignWithGitKey(root, canonicalJson(body), BYPASS_NOTE_NAMESPACE));
    if (!signature) return yield* unavailable("no SSH signature: set gpg.format=ssh and user.signingkey to an ed25519 key");
    return { ...body, signature };
  });
}

/**
 * A warning when CI would refuse the note just written: its key is not a Planner key at the default branch tip
 * (origin/HEAD itself, which a pull request's base.sha is), not the merge-base the anchor is read from.
 */
function noteCheckWarning(root: string, commit: string, note: Record<string, unknown>): Effect.Effect<string | null, never, GitService> {
  return Effect.gen(function* () {
    const found = yield* breakGlassAnchorBase(root);
    const signers = found.ok ? yield* gitRun(root, ["cat-file", "blob", `${found.tip}:${REL_PLANNER_SIGNING_PUB}`]) : null;
    const verdict = bypassNoteVerdict(JSON.stringify(note), commit, signers?.ok ? signers.stdout : null);
    return verdict.ok ? null : `break-glass: CI will refuse this note: ${verdict.why}`;
  });
}

function runBreakGlassAudit(
  root: string,
  options: { reason: string; msnId?: string | null; missionFile?: string; commit?: string; auditCommit?: boolean },
): Effect.Effect<{ commitSha: string; warning: string | null }, Refused, GitService | FsService | ProcService> {
  return Effect.gen(function* () {
    const commitSha = yield* resolveAuditCommit(root, options.commit);
    const payload: BypassAuditPayload = {
      v: 1,
      reason: options.reason,
      ts: new Date(yield* Clock.currentTimeMillis).toISOString(),
      ...(options.msnId ? { msn_id: options.msnId } : {}),
      ...(options.missionFile ? { mission_file: options.missionFile } : {}),
    };
    if (options.auditCommit === true) {
      const subjectReason = options.reason.length > 72 ? `${options.reason.slice(0, 69)}...` : options.reason;
      const r = yield* gitRun(root, ["commit", "--allow-empty", "-m", `[GXT-AUDIT] break-glass: ${subjectReason}`, "-m", JSON.stringify(payload, null, 2)]);
      if (!r.ok) return yield* refused(`audit commit failed: ${r.stderr.trim() || "unknown"}`);
      return { commitSha: (yield* revParse(root, "HEAD")) ?? commitSha, warning: null };
    }
    const note = yield* signedBypassNote(root, commitSha, payload);
    yield* writeBypassGitNote(root, commitSha, note);
    return { commitSha, warning: yield* noteCheckWarning(root, commitSha, note) };
  });
}

interface BreakGlassAuditOk {
  /** A failed ledger append, for the presenter. */
  warnings: string[];
  kind: "ok";
  missionRel: string;
  commitSha: string;
  reason: string;
  msnId?: string;
  auditCommit: boolean;
}

interface BreakGlassAuditFail {
  kind: "fail";
  error: unknown;
}

type BreakGlassAuditOutcome = BreakGlassAuditOk | BreakGlassAuditFail;

/** Single break-glass audit path shared by human and JSON presenters: every failure, refusal or not, is the fail outcome. */
export function runBreakGlassAuditFlow(root: string, mission: ParsedMission, options: VerifyEvaluation): Effect.Effect<BreakGlassAuditOutcome, never, GitService | FsService | ProcService> {
  const flow = Effect.gen(function* () {
    const reason = yield* validateBreakGlassReason(options.breakGlassReason);
    yield* assertBypassSecretAuthorized(root);
    const missionRel = toPosixRel(root, mission.rawPath);
    const { commitSha, warning: noteWarning } = yield* runBreakGlassAudit(root, {
      reason,
      msnId: mission.msnId,
      missionFile: missionRel,
      commit: options.breakGlassCommit,
      auditCommit: options.auditCommit === true,
    });
    const ledger = yield* appendLedgerIfEnabled(root, "break_glass", msnIdOrDefault(mission), {
      reason_sha256: crypto.createHash("sha256").update(reason).digest("hex"),
      error_code: "BREAK_GLASS",
    });
    const warnings = [noteWarning, ledgerFailureLine(ledger)].filter((w): w is string => w !== null);
    return { kind: "ok", warnings, missionRel, commitSha, reason, msnId: mission.msnId ?? undefined, auditCommit: options.auditCommit === true } satisfies BreakGlassAuditOutcome;
  });
  // eslint-disable-next-line no-restricted-syntax -- refusal-ok: any failure is the fail outcome the presenters report, as the catch was
  return Effect.catchCause(flow, (cause) => Effect.succeed<BreakGlassAuditOutcome>({ kind: "fail", error: Cause.squash(cause) }));
}
