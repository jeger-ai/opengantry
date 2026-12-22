/**
 * MSN-0381 (issue #356, ADR-0063 Q10): the break-glass anchor is read from the trusted base commit. The old attack wrote
 * `.gitagent/foreman/BYPASS.sha256` next to a secret it chose; neither a working-tree edit nor a commit on the branch
 * under review moves the anchor now, and no base or no anchor at the base refuses.
 */
import { runTest } from "#core/testing/run-test.js";
import { PlatformLive } from "#git/platform.js";
import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { gitChildEnv } from "#git/git-env.js";
import { ENV_BYPASS_SECRET, bypassAuthorization, isBypassSecretAuthorized } from "#missions/break-glass.js";

const ANCHOR = path.join(".gitagent", "foreman", "BYPASS.sha256");
const TEAM = "team-secret-held-by-the-planner";
const MINE = "secret-the-candidate-chose";

function git(dest: string, ...args: string[]): string {
  const r = spawnSync("git", ["-C", dest, ...args], { encoding: "utf8", env: gitChildEnv() });
  assert.equal(r.status, 0, `git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
}

function writeAnchor(dest: string, secret: string): void {
  fs.mkdirSync(path.join(dest, ".gitagent", "foreman"), { recursive: true });
  fs.writeFileSync(path.join(dest, ANCHOR), `${crypto.createHash("sha256").update(secret, "utf8").digest("hex")}\n`);
}

/** A repository whose main branch committed the team anchor. */
function repo(prefix: string): string {
  const dest = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  git(dest, "init", "-q", "-b", "main");
  git(dest, "config", "user.email", "t@example.com");
  git(dest, "config", "user.name", "T");
  writeAnchor(dest, TEAM);
  git(dest, "add", "-A");
  git(dest, "commit", "-qm", "anchor");
  return dest;
}

async function withSecret<T>(secret: string | undefined, fn: () => Promise<T>): Promise<T> {
  const prev = process.env[ENV_BYPASS_SECRET];
  if (secret === undefined) delete process.env[ENV_BYPASS_SECRET];
  else process.env[ENV_BYPASS_SECRET] = secret;
  try {
    return await fn();
  } finally {
    if (prev === undefined) delete process.env[ENV_BYPASS_SECRET];
    else process.env[ENV_BYPASS_SECRET] = prev;
  }
}

const verdictCode = async (dest: string, secret: string | undefined): Promise<string> => {
  const v = await withSecret(secret, async () => runTest(bypassAuthorization(dest), PlatformLive));
  return v.ok ? "ok" : v.code;
};

test("break-glass: a working-tree anchor edit does not grant bypass (the old attack)", async () => {
  const dest = repo("og-auth-bg-wt-");
  writeAnchor(dest, MINE);
  assert.equal(await withSecret(MINE, async () => runTest(isBypassSecretAuthorized(dest), PlatformLive)), false);
  assert.equal(await verdictCode(dest, MINE), "BYPASS_SECRET_INVALID");
  assert.equal(await withSecret(TEAM, async () => runTest(isBypassSecretAuthorized(dest), PlatformLive)), true, "the committed anchor still authorizes the team secret");
});

test("break-glass: an anchor committed on the branch under review does not grant bypass", async () => {
  const dest = repo("og-auth-bg-branch-");
  git(dest, "checkout", "-qb", "feature");
  writeAnchor(dest, MINE);
  git(dest, "commit", "-qam", "rewrite anchor");
  assert.equal(await verdictCode(dest, MINE), "BYPASS_SECRET_INVALID");
  assert.equal(await verdictCode(dest, TEAM), "ok");
});

test("break-glass: with a remote, a local commit on main does not move the anchor", async () => {
  const origin = repo("og-auth-bg-origin-");
  const dest = fs.mkdtempSync(path.join(os.tmpdir(), "og-auth-bg-clone-"));
  git(path.dirname(dest), "clone", "-q", origin, dest);
  git(dest, "config", "user.email", "t@example.com");
  git(dest, "config", "user.name", "T");
  writeAnchor(dest, MINE);
  git(dest, "commit", "-qam", "rewrite anchor on local main");
  assert.equal(await verdictCode(dest, MINE), "BYPASS_SECRET_INVALID");
  assert.equal(await verdictCode(dest, TEAM), "ok");
});

test("break-glass: no base commit or no anchor at the base fails closed", async () => {
  const plain = fs.mkdtempSync(path.join(os.tmpdir(), "og-auth-bg-nogit-"));
  writeAnchor(plain, MINE);
  assert.equal(await verdictCode(plain, MINE), "BYPASS_BASE_UNKNOWN", "not a repository");

  const orphan = repo("og-auth-bg-orphan-");
  git(orphan, "checkout", "-q", "--orphan", "elsewhere");
  git(orphan, "commit", "-qm", "unrelated history");
  git(orphan, "branch", "-D", "main");
  assert.equal(await verdictCode(orphan, TEAM), "BYPASS_BASE_UNKNOWN", "no default branch");

  const unanchored = fs.mkdtempSync(path.join(os.tmpdir(), "og-auth-bg-none-"));
  git(unanchored, "init", "-q", "-b", "main");
  git(unanchored, "config", "user.email", "t@example.com");
  git(unanchored, "config", "user.name", "T");
  fs.writeFileSync(path.join(unanchored, "README.md"), "x\n");
  git(unanchored, "add", "-A");
  git(unanchored, "commit", "-qm", "init");
  writeAnchor(unanchored, MINE);
  assert.equal(await verdictCode(unanchored, MINE), "BYPASS_NOT_CONFIGURED", "an uncommitted anchor is not an anchor");
  assert.equal(await verdictCode(repo("og-auth-bg-nosecret-"), undefined), "BYPASS_SECRET_MISSING");
});

/** A clone whose origin/HEAD names main (team anchor), with a branch `master` the candidate pushed to origin. */
function cloneWithPushedMaster(): string {
  const origin = repo("og-auth-bg-two-origin-");
  const dest = fs.mkdtempSync(path.join(os.tmpdir(), "og-auth-bg-two-"));
  git(path.dirname(dest), "clone", "-q", origin, dest);
  git(dest, "config", "user.email", "t@example.com");
  git(dest, "config", "user.name", "T");
  writeAnchor(dest, MINE);
  git(dest, "commit", "-qam", "candidate anchor");
  git(dest, "push", "-q", "origin", "HEAD:refs/heads/master");
  git(dest, "fetch", "-q", "origin");
  return dest;
}

test("break-glass: origin/HEAD decides; a pushed origin/master closer to HEAD does not win", async () => {
  const dest = cloneWithPushedMaster();
  assert.equal(git(dest, "symbolic-ref", "refs/remotes/origin/HEAD"), "refs/remotes/origin/main");
  assert.equal(await verdictCode(dest, MINE), "BYPASS_SECRET_INVALID", "the candidate's anchor on origin/master is ignored");
  assert.equal(await verdictCode(dest, TEAM), "ok");
  // Without origin/HEAD, two remote default names are ambiguous: refuse rather than guess.
  git(dest, "remote", "set-head", "origin", "--delete");
  assert.equal(await verdictCode(dest, MINE), "BYPASS_BASE_UNKNOWN");
  assert.equal(await verdictCode(dest, TEAM), "BYPASS_BASE_UNKNOWN");
});

test("break-glass: a remote default without shared history refuses; local main is never the fallback", async () => {
  const dest = fs.mkdtempSync(path.join(os.tmpdir(), "og-auth-bg-unrelated-"));
  git(dest, "init", "-q", "-b", "main");
  git(dest, "config", "user.email", "t@example.com");
  git(dest, "config", "user.name", "T");
  writeAnchor(dest, MINE);
  git(dest, "add", "-A");
  git(dest, "commit", "-qm", "candidate anchor on local main, equal to HEAD");
  const unrelated = repo("og-auth-bg-unrelated-origin-");
  git(dest, "remote", "add", "origin", unrelated);
  git(dest, "fetch", "-q", "origin");
  assert.equal(await verdictCode(dest, MINE), "BYPASS_BASE_UNKNOWN", "origin/main exists without a merge-base");
  git(dest, "remote", "set-head", "origin", "main");
  assert.equal(await verdictCode(dest, MINE), "BYPASS_BASE_UNKNOWN", "origin/HEAD exists without a merge-base");
});

/** A clone of a repository whose main committed the team anchor, plus a local commit on main with the candidate's anchor. */
function cloneWithCandidateOnMain(): { dest: string; candidate: string } {
  const origin = repo("og-auth-bg-tier-origin-");
  const dest = fs.mkdtempSync(path.join(os.tmpdir(), "og-auth-bg-tier-"));
  git(path.dirname(dest), "clone", "-q", origin, dest);
  git(dest, "config", "user.email", "t@example.com");
  git(dest, "config", "user.name", "T");
  writeAnchor(dest, MINE);
  git(dest, "commit", "-qam", "candidate anchor");
  return { dest, candidate: git(dest, "rev-parse", "HEAD") };
}

test("break-glass: with a remote, deleting the remote-tracking refs never falls back to local main (review round 2)", async () => {
  const { dest, candidate } = cloneWithCandidateOnMain();
  git(dest, "symbolic-ref", "--delete", "refs/remotes/origin/HEAD");
  git(dest, "update-ref", "-d", "refs/remotes/origin/main");
  git(dest, "update-ref", "refs/heads/main", candidate);
  const v = await withSecret(MINE, async () => runTest(bypassAuthorization(dest), PlatformLive));
  assert.equal(v.ok, false);
  assert.equal(v.ok ? "ok" : v.code, "BYPASS_BASE_UNKNOWN");
  assert.match(v.ok ? "" : v.message, /git fetch && git remote set-head origin --auto/);
  assert.equal(await verdictCode(dest, TEAM), "BYPASS_BASE_UNKNOWN", "no base at all until origin/HEAD is restored");
});

test("break-glass: with a remote and no origin/HEAD, an origin/main moved to HEAD is not a base (review round 2)", async () => {
  const { dest, candidate } = cloneWithCandidateOnMain();
  git(dest, "symbolic-ref", "--delete", "refs/remotes/origin/HEAD");
  git(dest, "update-ref", "refs/remotes/origin/main", candidate);
  assert.equal(await verdictCode(dest, MINE), "BYPASS_BASE_UNKNOWN");
  // Restoring origin/HEAD the way the hint says brings back the base (origin/main itself is the disclosed local limit).
  git(dest, "update-ref", "refs/remotes/origin/main", `${candidate}~1`);
  git(dest, "remote", "set-head", "origin", "main");
  assert.equal(await verdictCode(dest, MINE), "BYPASS_SECRET_INVALID");
  assert.equal(await verdictCode(dest, TEAM), "ok");
});

test("break-glass: a remote other than origin also disables the local tier", async () => {
  const dest = repo("og-auth-bg-upstream-");
  git(dest, "remote", "add", "upstream", repo("og-auth-bg-upstream-src-"));
  assert.equal(await verdictCode(dest, TEAM), "BYPASS_BASE_UNKNOWN", "local main is used only without any remote");
  git(dest, "remote", "remove", "upstream");
  assert.equal(await verdictCode(dest, TEAM), "ok", "no remote: local main is the base");
});
