import { PlatformLive } from "#git/platform.js";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { Layer } from "effect";
import { generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { runCageCheckEffect } from "#cage/cage-check.js";
import { APPROVAL_SIGNATURE_NAMESPACE, approvalSignedMessage, parseDependencyApproval, sshSignatureSignedData } from "#core/dependency-approval.js";
import { parseNpmLockfile, type NpmGraph } from "#core/dependency-graph.js";
import { dependencyPolicyRevision } from "#core/dependency-policy.js";
import { gitChildEnv } from "#git/git-env.js";
import type { Platform } from "#git/services.js";
import { PlatformFaulty } from "#git/testing/platform-test.js";
import { checkMsnRange } from "#missions/ci-checks.js";
import { loadManifestEffect } from "#missions/manifest.js";
import { discoverChangedMissions } from "#missions/mission-changed.js";
import { discoverChangedMissionFiles } from "#missions/mission-verify/engine.js";
import { evaluateTrustedAutomationCommit } from "#missions/trusted-automation.js";
import { verifyLedgerChain } from "#plane/ledger-chain.js";
import { runTest } from "#core/testing/run-test.js";
import { parseVerifyYaml } from "#verify/contract.js";
import { SigstoreLive } from "#verify/keyless.js";
import { runVerifyContract, type VerifyContractResult } from "#verify/run.js";
import { runVerifyCheck } from "#verify/checks.js";
import { writeManifest } from "./test-fixtures.js";
import { appendLedgerFixture } from "./test-org-fixtures.js";

/**
 * MSN-0389 (issues #355/#356): a git read that fails, or comes back cut short, never counts as success or as
 * "nothing there". The seam below makes git reads fail, or be cut, on demand: a cut read is one whose output passed
 * `maxBuffer` (ENOBUFS under the spawnSync of 4.x).
 */

// --- the fault seam -------------------------------------------------------------------------------------------

let current: Layer.Layer<Platform> = PlatformLive;
const platform = () => current;
const verifyPlatform = () => Layer.merge(current, SigstoreLive);
/** Real git, except for the calls `match` selects: `{ cut: n }` gives their stdout a maxBuffer of n bytes, "fail" reports exit 128 with none. */
const inject = (match: (args: string[]) => boolean, fault: "fail" | { cut: number }): void => void (current = PlatformFaulty((args) => match([...args]), fault));
test.afterEach(() => void (current = PlatformLive));

const has = (...parts: string[]) => (args: string[]) => parts.every((p) => args.some((a) => a === p || a.includes(p)));

// --- repositories ---------------------------------------------------------------------------------------------

const temps: string[] = [];
test.after(() => {
  for (const t of temps) fs.rmSync(t, { recursive: true, force: true });
});
function tmp(prefix: string): string {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  temps.push(d);
  return d;
}

function git(dest: string, ...args: string[]): string {
  const r = spawnSync("git", ["-C", dest, "-c", "user.email=fixture@example.com", "-c", "user.name=Fixture", "-c", "commit.gpgsign=false", ...args], {
    encoding: "utf8",
    env: gitChildEnv(),
  });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
}

function commit(dest: string, files: Record<string, string>, message: string, author = "fixture@example.com"): string {
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dest, rel)), { recursive: true });
    fs.writeFileSync(path.join(dest, rel), text);
  }
  git(dest, "add", "-A");
  git(dest, "-c", `user.email=${author}`, "commit", "-q", "--allow-empty", "-m", message);
  return git(dest, "rev-parse", "HEAD");
}

function newRepo(prefix: string, files: Record<string, string>): { dest: string; base: string } {
  const dest = tmp(prefix);
  git(dest, "init", "-q", "-b", "main");
  return { dest, base: commit(dest, files, "base") };
}

// A verify function refuses (gxtCode).
const gitFailed = (code: string) => (err: unknown) => ((err as { code?: string }).code ?? (err as { gxtCode?: string }).gxtCode) === code;
const mentionsGit = (err: unknown) => /git .*failed|injected failure|output exceeded maxBuffer/.test((err as Error).message);

// --- dependency approvals (verify --contract) -------------------------------------------------------------------

const REG = "https://registry.npmjs.org/";
const reg = (name: string, version: string) => ({ version, resolved: `${REG}${name}/-/${name}-${version}.tgz`, integrity: `sha512-${name}-${version}` });
const lock = (deps: Record<string, string>, pkgs: Record<string, unknown>) =>
  `${JSON.stringify({ name: "app", version: "1.0.0", lockfileVersion: 3, requires: true, packages: { "": { name: "app", version: "1.0.0", dependencies: deps }, ...pkgs } }, null, 2)}\n`;
const manifest = (deps: Record<string, string>) => `${JSON.stringify({ name: "app", version: "1.0.0", dependencies: deps }, null, 2)}\n`;
const BASE = { deps: { a: "^1.0.0" }, pkgs: { "node_modules/a": reg("a", "1.0.0") } };
const ADDED = { deps: { a: "^1.0.0", b: "^1.0.0" }, pkgs: { "node_modules/a": reg("a", "1.0.0"), "node_modules/b": reg("b", "1.0.0") } };
const BASE_GRAPH = (): NpmGraph => graph(lock(BASE.deps, BASE.pkgs), manifest(BASE.deps));
const policy = (): string => [
  "schema: opengantry.verify.v1",
  "dependencies:",
  "  schema: opengantry.dependency-policy.v1",
  "  mode: enforce",
  "  ecosystems:",
  "    npm:",
  "      lockfile_versions: [2, 3]",
  '      npm_version: "11.6.2"',
  "  registries:",
  `    - ${REG}`,
  `  approved_baseline_digest: "${BASE_GRAPH().digest}"`,
  "  lifecycle:",
  "    default: deny",
  "",
].join("\n");

function sshString(b: Buffer | string): Buffer {
  const body = typeof b === "string" ? Buffer.from(b) : b;
  const len = Buffer.alloc(4);
  len.writeUInt32BE(body.length);
  return Buffer.concat([len, body]);
}
const { privateKey, publicKey } = generateKeyPairSync("ed25519");
const KEY: { priv: KeyObject; blob: Buffer } = {
  priv: privateKey,
  blob: Buffer.concat([sshString("ssh-ed25519"), sshString(Buffer.from(publicKey.export({ format: "jwk" }).x!, "base64url"))]),
};
function sshsig(message: string): string {
  const sig = sign(null, sshSignatureSignedData(message, APPROVAL_SIGNATURE_NAMESPACE, "sha512"), KEY.priv);
  const blob = Buffer.concat([
    Buffer.from("SSHSIG"),
    Buffer.from([0, 0, 0, 1]),
    sshString(KEY.blob),
    sshString(APPROVAL_SIGNATURE_NAMESPACE),
    sshString(""),
    sshString("sha512"),
    sshString(Buffer.concat([sshString("ssh-ed25519"), sshString(sig)])),
  ]);
  return `-----BEGIN SSH SIGNATURE-----\n${blob.toString("base64")}\n-----END SSH SIGNATURE-----\n`;
}

function graph(lockText: string, manifestText: string): NpmGraph {
  const r = parseNpmLockfile(lockText, { manifest: manifestText });
  assert.equal(r.status, "ok");
  return (r as { graph: NpmGraph }).graph;
}

/** A signed approval of `b` in the added graph, and a revocation of that approval. */
async function approvalAndRevocation(): Promise<{ approval: string; revocation: string }> {
  const head = graph(lock(ADDED.deps, ADDED.pkgs), manifest(ADDED.deps));
  const b = head.nodes.find((n) => n.location === "node_modules/b")!;
  const body = {
    schema: "opengantry.dependency-approval.v1",
    lockfile: "package-lock.json",
    graph_digest: head.digest,
    policy_revision: dependencyPolicyRevision((await runTest(parseVerifyYaml(policy()), platform())).dependencies!),
    identities: [{ name: b.name, version: b.version, source: { kind: b.source.kind, ref: b.source.ref }, integrity: b.integrity }],
    lifecycle: [],
    root_scripts: [],
    files: [],
    approver: "planner@example.com",
    issued_at: "2026-11-16T00:00:00Z",
    expires_at: "2026-12-16T00:00:00Z",
  };
  const approval = `${JSON.stringify({ ...body, signature: sshsig(approvalSignedMessage(body)) }, null, 2)}\n`;
  const revocation = `${JSON.stringify({
    schema: "opengantry.dependency-revocation.v1",
    revokes: [parseDependencyApproval(approval).id],
    reason: "key compromise",
    revoked_by: "planner@example.com",
    issued_at: "2026-11-16T06:00:00Z",
  })}\n`;
  return { approval, revocation };
}

test("verify --contract: a truncated approvals listing that drops a revocation holds instead of admitting the revoked approval (MSN-0389)", async () => {
  const { approval, revocation } = await approvalAndRevocation();
  const { dest, base } = newRepo("og-trunc-approvals-", {
    "verify.yaml": policy(),
    "package.json": manifest(BASE.deps),
    "package-lock.json": lock(BASE.deps, BASE.pkgs),
    ".gitagent/foreman/PLANNER.signing.pub": `planner@example.com ssh-ed25519 ${KEY.blob.toString("base64")}\n`,
    ".gitagent/dependency-approvals/b.json": approval,
    ".gitagent/dependency-approvals/z-revoke-b.json": revocation,
  });
  commit(dest, { "package.json": manifest(ADDED.deps), "package-lock.json": lock(ADDED.deps, ADDED.pkgs) }, "add b");
  const run = async (): Promise<VerifyContractResult> => runTest(runVerifyContract({ cwd: dest, base, now: "2026-11-17T12:00:00Z" }), verifyPlatform());

  const honest = await run();
  assert.equal(honest.status, "fail", "the revocation is honoured when the listing is complete");
  assert.ok(honest.dependencies!.reasons.some((r) => r.code === "approval_revoked"));

  // The listing is cut after the approval: a read that kept the cut output would miss the revocation, sorted after it.
  inject(has("ls-tree", ".gitagent/dependency-approvals/"), { cut: ".gitagent/dependency-approvals/b.json\0".length });
  let truncated: VerifyContractResult | null = null;
  try {
    truncated = await run();
  } catch (err) {
    assert.ok(mentionsGit(err), String(err));
  }
  if (truncated) {
    assert.notEqual(truncated.status, "pass", "a revoked approval must not admit b");
    assert.notEqual(truncated.dependencies!.outcome, "pass");
    assert.deepEqual(truncated.dependencies!.approvals_used, []);
  }
});

// --- verify contract authority from the base ----------------------------------------------------------------------

const STRICT = ["schema: opengantry.verify.v1", "scope:", "  allowed_paths: [app]", "  forbidden_paths: [app/secret]", ""].join("\n");
const LOOSE = ["schema: opengantry.verify.v1", "scope:", "  allowed_paths: [app]", "  forbidden_paths: []", ""].join("\n");

test("verify --contract: a failed tracking check does not let a tracked contract be read from the change (MSN-0389)", async () => {
  const { dest, base } = newRepo("og-trunc-tracked-", { "ci/strict.yaml": STRICT, "app/x.txt": "x\n" });
  commit(dest, { "ci/strict.yaml": LOOSE, "app/secret/key.txt": "k\n" }, "loosen the contract and touch the forbidden path");
  const run = async () => runTest(runVerifyContract({ cwd: dest, base, contract: "ci/strict.yaml" }), verifyPlatform());
  assert.equal((await run()).status, "fail", "the base contract forbids app/secret");

  inject(has("ls-files"), "fail");
  await assert.rejects(run, gitFailed("GXT_VERIFY_GIT_FAILED"));
});

test("verify --contract: a failed read of the base verify.yaml is an error, not a repository without law (MSN-0389)", async () => {
  const { dest, base } = newRepo("og-trunc-repolaw-", { "verify.yaml": STRICT, "app/x.txt": "x\n" });
  commit(dest, { "app/secret/key.txt": "k\n" }, "touch the forbidden path");
  const outside = tmp("og-trunc-task-");
  fs.writeFileSync(path.join(outside, "gate.json"), JSON.stringify({ schema: "opengantry.gate.v1", base, allowed_paths: ["."], forbidden_paths: [], checks: [] }));
  const run = async () => runTest(runVerifyContract({ cwd: dest, contract: path.join(outside, "gate.json") }), verifyPlatform());
  assert.equal((await run()).status, "fail", "the base verify.yaml forbids app/secret under any task contract");

  inject(has(`${base}:verify.yaml`), "fail");
  await assert.rejects(run, gitFailed("GXT_VERIFY_GIT_FAILED"));
});

// --- cage check rules at base ------------------------------------------------------------------------------------

test("cage check: a failed read of the base manifest is an error, not a manifest without zones (MSN-0389)", async () => {
  const dest = tmp("og-trunc-cage-");
  git(dest, "init", "-q", "-b", "main");
  writeManifest(dest, { app: { trust_threshold: "Tier-2", tmvc_roots: ["src/"], forbidden_zones: ["infra/"] } });
  const base = commit(dest, { "infra/main.tf": "# infra\n", "README.md": "r\n" }, "base");
  commit(dest, { "infra/main.tf": "# changed\n" }, "edit a forbidden zone");
  assert.equal((await runTest(runCageCheckEffect({ cwd: dest, base }), platform())).status, "violations");

  inject(has(".gitagent/foreman/MANIFEST.json"), "fail");
  await assert.rejects(async () => runTest(runCageCheckEffect({ cwd: dest, base }), platform()), gitFailed("GXT_CAGE_CHECK_RULES_INVALID"));
});

// --- CI checks, trusted automation, mission discovery -------------------------------------------------------------

function appRepo(prefix: string): { dest: string; base: string } {
  const dest = tmp(prefix);
  git(dest, "init", "-q", "-b", "main");
  writeManifest(dest, { app: { trust_threshold: "Tier-2", tmvc_roots: ["src/"], forbidden_zones: [] } });
  return { dest, base: commit(dest, { "src/a.ts": "export const a = 1;\n" }, "base") };
}

test("ci msn-range: a failed commit listing fails the check instead of finding no commits (MSN-0389)", async () => {
  const { dest, base } = appRepo("og-trunc-msn-");
  const head = commit(dest, { "src/a.ts": "export const a = 2;\n" }, "feat: no mission");
  assert.equal((await runTest(checkMsnRange(dest, await runTest(loadManifestEffect(dest), PlatformLive), base, head), platform())).ok, false);

  inject(has("rev-list"), "fail");
  await assert.rejects(async () => runTest(checkMsnRange(dest, await runTest(loadManifestEffect(dest), PlatformLive), base, head), platform()), mentionsGit);
});

test("trusted automation: a failed numstat is an error, not zero changed lines (MSN-0389)", async () => {
  const BOT = "223556219+Copilot@users.noreply.github.com";
  const { dest } = appRepo("og-trunc-ta-");
  const rules = { trusted_automation: { rules: [{ id: "autofix", allowed_actors: [BOT], allowed_paths: ["src/**"], allowed_structural_changes: ["bounded_content"], max_net_loc: 5 }] } };
  commit(dest, { ".gitagent/config.json": JSON.stringify(rules) }, "policy");
  const head = commit(dest, { "src/a.ts": `export const a = 2;\n${"// padding\n".repeat(30)}` }, "fix: oversized autofix", BOT);
  const honest = await runTest(evaluateTrustedAutomationCommit(dest, await runTest(loadManifestEffect(dest), PlatformLive), head, "HEAD^"), platform());
  assert.equal(honest.eligible, false);
  assert.match(honest.reason, /net_loc/);

  inject(has("--numstat"), "fail");
  await assert.rejects(async () => runTest(evaluateTrustedAutomationCommit(dest, await runTest(loadManifestEffect(dest), PlatformLive), head, "HEAD^"), platform()), mentionsGit);
});

test("mission discovery: a failed diff or log is an error, not 'no missions changed' (MSN-0389)", async () => {
  const { dest, base } = appRepo("og-trunc-missions-");
  commit(dest, { ".gitagent/missions/MSN-0001.x.yaml": "msn_id: MSN-0001\n" }, "[MSN-0001] legislate");
  assert.deepEqual(await runTest(discoverChangedMissionFiles(dest, base), platform()), [".gitagent/missions/MSN-0001.x.yaml"]);

  inject(has("diff"), "fail");
  await assert.rejects(async () => runTest(discoverChangedMissionFiles(dest, base), platform()), mentionsGit);
  current = PlatformLive;
  inject(has("log", "--no-merges"), "fail");
  await assert.rejects(async () => runTest(discoverChangedMissions(dest, { baseRef: base, headRef: "HEAD" }), platform()), mentionsGit);
});

// --- ledger chain -------------------------------------------------------------------------------------------------

test("ledger chain: a failed commit listing is reported, not read as an empty valid chain (MSN-0389)", async () => {
  const dest = tmp("og-trunc-ledger-");
  git(dest, "init", "-q", "-b", "main");
  // The ledger appends with git commit-tree, which reads the repository's own identity (CI has no global one).
  git(dest, "config", "user.email", "fixture@example.com");
  git(dest, "config", "user.name", "Fixture");
  commit(dest, { "README.md": "r\n" }, "init");
  await appendLedgerFixture(dest, { msn_id: "MSN-0100" });
  await appendLedgerFixture(dest, { msn_id: "MSN-0101" });
  assert.equal((await runTest(verifyLedgerChain(dest), platform())).count, 2);

  inject(has("rev-list"), { cut: 0 });
  const r = await runTest(verifyLedgerChain(dest), platform());
  assert.equal(r.ok, false);
  assert.ok(r.errors.length > 0);
});

test("verify check: a run killed by a signal is never judged against the baseline (MSN-0389 review)", async () => {
  const dest = tmp("og-trunc-signal-");
  const check = { name: "unit", run: "echo 'FAIL known-flake'; kill -9 $$", expect: "exit0" as const, heavy: false, quickRun: null, failures: "^FAIL (\\S+)" };
  const r = await runTest(runVerifyCheck(dest, check, "full", { unit: { failures: ["known-flake"], exit: 1 } }), platform());
  assert.equal(r.result.ok, false, r.result.reason);
  assert.match(r.result.reason, /killed by SIGKILL/);
});

test("ledger chain: an unreadable tip is a broken chain, a missing ledger ref is still empty and valid (MSN-0389 review)", async () => {
  const dest = tmp("og-trunc-ledger-tip-");
  git(dest, "init", "-q", "-b", "main");
  git(dest, "config", "user.email", "fixture@example.com");
  git(dest, "config", "user.name", "Fixture");
  commit(dest, { "README.md": "r\n" }, "init");
  const none = await runTest(verifyLedgerChain(dest), platform());
  assert.equal(none.ok, true);
  assert.equal(none.count, 0);

  await appendLedgerFixture(dest, { msn_id: "MSN-0100" });
  inject(has("rev-parse"), "fail");
  const r = await runTest(verifyLedgerChain(dest), platform());
  assert.equal(r.ok, false);
  assert.match(r.errors.join("\n"), /cannot read the ledger tip/);
});

test("verify: a merge-base that fails is refused, not taken for \"no common commit\" (MSN-0549)", async () => {
  const { dest } = newRepo("og-fork-point-", { "verify.yaml": "schema: opengantry.verify.v1\nchecks: []\n" });
  git(dest, "checkout", "-q", "-b", "work");
  commit(dest, { "mine.txt": "mine\n" }, "mine");
  git(dest, "checkout", "-q", "main");
  commit(dest, { "theirs.txt": "theirs\n" }, "theirs");
  git(dest, "checkout", "-q", "work");
  const run = async () => runTest(runVerifyContract({ cwd: dest, base: "main" }), verifyPlatform());
  assert.deepEqual((await run()).paths.changed, ["mine.txt"]);
  inject(has("merge-base"), "fail");
  await assert.rejects(run, (err) => gitFailed("GXT_VERIFY_GIT_FAILED")(err) && /cannot tell where the change left the base: fatal: injected failure/.test((err as Error).message));
  // Exit 1 stays git's answer "none": the diff that needs a common commit then says so, as before.
  current = PlatformLive;
  git(dest, "checkout", "-q", "--orphan", "alone");
  commit(dest, { "alone.txt": "alone\n" }, "alone");
  await assert.rejects(run, /git diff --name-only .* failed/);
});
