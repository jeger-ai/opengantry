import { runTest } from "#core/testing/run-test.js";
import { PlatformLive } from "#git/platform.js";
import { runBridgePromise } from "#core/run-bridge.js";
import { Effect } from "effect";
import { bridgePlatform } from "#git/bridge-platform.js";
import { runBridgeSync } from "#core/run-bridge.js";
/**
 * The admission journal file and its run-record anchor (issue #356 slice 3, owner decision Q6): one exclusive lock with
 * no stale takeover, fsynced appends, a cap that refuses rather than drops, and verify catching a cut or a rewrite.
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { evaluateRunRecord, RUN_RECORD_SCHEMA, type RunRecord } from "#core/run-record.js";
import { verifyAdmissionJournal } from "#core/admission-journal.js";
import { ADMISSION_JOURNAL_REL, AdmissionJournalFile, isAdmissionJournalRefusal, admissionJournalPath, withAdmissionJournalLock } from "#missions/admission/journal-file.js";
import { ADMISSION_JOURNAL_NOT_VERIFIED_LABEL, admissionJournalAnchorForRecord, admissionJournalProblem, checkAdmissionJournalAnchor, evaluateRunRecordPhase, writeRunRecord } from "#missions/mission-verify/run-record.js";
import { brokerStateDir } from "#missions/admission/serve.js";
import { loadManifestEffect } from "#missions/manifest.js";
import { parseMissionFile } from "#missions/mission/parser.js";
import { REL_PLANNER_ALLOWLIST } from "#missions/planner-identity.js";
import { getRepoRoot } from "../test-git.js";
import { copyMissionSchema, gitCommit, gitInitCommit, writeManifest } from "../test-fixtures.js";
import { brokerRepo, openBroker, writeMessage, writePolicy } from "./fixtures.js";

function receipt(i: number): Parameters<AdmissionJournalFile["append"]>[0] {
  return {
    schema: "opengantry.admission-receipt.v1",
    receiptKind: "effect",
    operationId: `op-${i}`,
    attemptId: "at-1",
    requestDigest: "a".repeat(64),
    actorIdentity: { harness: "claude-code", sessionId: "s", taskId: "t" },
    capabilityId: "ubuntu-26.04-x64/claude-code/workspace.write",
    observedLevel: "unproven",
    state: "confirmed",
    ambiguity: null,
    provenance: { observer: "test", evidenceDigest: null },
  };
}

function journalWith(n: number): { root: string; file: string; journal: AdmissionJournalFile } {
  const { root } = brokerRepo();
  const file = runBridgeSync(admissionJournalPath(root), bridgePlatform())!;
  const { journal } = runBridgeSync(AdmissionJournalFile.open(file), bridgePlatform());
  for (let i = 0; i < n; i += 1) runBridgeSync(journal.append(receipt(i)), bridgePlatform());
  return { root, file, journal };
}

test("the journal lives under the git dir and every appended line verifies", () => {
  const { root, file, journal } = journalWith(3);
  assert.equal(file, path.join(fs.realpathSync(path.join(root, ".git")), ...ADMISSION_JOURNAL_REL.split("/")));
  const verdict = verifyAdmissionJournal(fs.readFileSync(file, "utf8"), journal.anchor);
  assert.equal(verdict.ok, true);
  assert.equal(journal.anchor.count, 3);
  assert.equal((fs.statSync(file).mode & 0o777).toString(8), "600");
});

test("a lock held by someone else is waited for and then refused; it is never taken over", () => {
  const { file, journal } = journalWith(1);
  const lock = `${file}.lock`;
  fs.writeFileSync(lock, "someone else\n");
  const reopened = AdmissionJournalFile.open;
  assert.throws(() => runBridgeSync(withAdmissionJournalLock(file, Effect.succeed(1), 50), bridgePlatform()), (e: unknown) => isAdmissionJournalRefusal(e) && e.gxtCode === "GXT_ADMISSION_JOURNAL_LOCKED");
  assert.throws(() => runBridgeSync(reopened(file, { lockWaitMs: 50 }), bridgePlatform()), /locked/);
  assert.equal(fs.readFileSync(lock, "utf8"), "someone else\n", "the foreign lock is left in place");
  fs.rmSync(lock);
  runBridgeSync(journal.append(receipt(9)), bridgePlatform());
  assert.equal(fs.existsSync(lock), false, "our own lock is released");
});

test("opening a journal that does not verify is refused, never repaired", () => {
  const { file } = journalWith(2);
  const lines = fs.readFileSync(file, "utf8").split("\n");
  fs.writeFileSync(file, `${lines[1]}\n${lines[0]}\n`);
  assert.throws(() => runBridgeSync(AdmissionJournalFile.open(file), bridgePlatform()), (e: unknown) => isAdmissionJournalRefusal(e) && e.gxtCode === "GXT_ADMISSION_JOURNAL_INVALID");
});

test("the cap refuses new records, lets an outcome use the reserve, and drops nothing", () => {
  const { root } = brokerRepo();
  const file = runBridgeSync(admissionJournalPath(root), bridgePlatform())!;
  const oneRecord = Buffer.byteLength(fs.readFileSync(journalWith(1).file, "utf8"));
  const { journal } = runBridgeSync(AdmissionJournalFile.open(file, { maxBytes: oneRecord + 10, reserveBytes: 2 * oneRecord }), bridgePlatform());
  runBridgeSync(journal.append(receipt(0)), bridgePlatform());
  assert.throws(() => runBridgeSync(journal.append(receipt(1)), bridgePlatform()), (e: unknown) => isAdmissionJournalRefusal(e) && e.gxtCode === "GXT_ADMISSION_JOURNAL_FULL");
  runBridgeSync(journal.append(receipt(1), { reserve: true }), bridgePlatform());
  assert.equal(verifyAdmissionJournal(fs.readFileSync(file, "utf8")).ok, true);
  assert.equal(journal.anchor.count, 2);
  assert.equal(journal.hasRoomForNewDispatch(), false);
});

test("run record: the anchor binds the journal; a later append still matches", () => {
  const { root, journal } = journalWith(2);
  const anchor = runBridgeSync(admissionJournalAnchorForRecord(root), bridgePlatform());
  assert.deepEqual(anchor, { path: ADMISSION_JOURNAL_REL, count: 2, head_digest: journal.anchor.headDigest });
  runBridgeSync(journal.append(receipt(5)), bridgePlatform());
  assert.equal(runBridgeSync(admissionJournalProblem(root, anchor), bridgePlatform()), null);
});

test("run record: no journal, no anchor (the field stays absent)", () => {
  const { root } = brokerRepo();
  assert.equal(runBridgeSync(admissionJournalAnchorForRecord(root), bridgePlatform()), undefined);
});

test("run record: verify detects a journal truncated at a record boundary", () => {
  const { root, file } = journalWith(3);
  const anchor = runBridgeSync(admissionJournalAnchorForRecord(root), bridgePlatform());
  const lines = fs.readFileSync(file, "utf8").split("\n").filter(Boolean);
  fs.writeFileSync(file, `${lines.slice(0, 2).join("\n")}\n`);
  assert.match(runBridgeSync(admissionJournalProblem(root, anchor), bridgePlatform()) ?? "", /truncated/);
});

test("run record: verify detects a journal rewritten from genesis with the same count", () => {
  const { root, file } = journalWith(3);
  const anchor = runBridgeSync(admissionJournalAnchorForRecord(root), bridgePlatform());
  fs.rmSync(file);
  const { journal } = runBridgeSync(AdmissionJournalFile.open(file), bridgePlatform());
  for (let i = 10; i < 13; i += 1) runBridgeSync(journal.append(receipt(i)), bridgePlatform());
  assert.match(runBridgeSync(admissionJournalProblem(root, anchor), bridgePlatform()) ?? "", /anchor_mismatch/);
});

test("run record: verify detects a deleted journal and a malformed anchor field", () => {
  const { root, file } = journalWith(1);
  const anchor = runBridgeSync(admissionJournalAnchorForRecord(root), bridgePlatform())!;
  fs.rmSync(file);
  assert.match(runBridgeSync(admissionJournalProblem(root, anchor), bridgePlatform()) ?? "", /missing/);
  assert.match(runBridgeSync(admissionJournalProblem(root, { ...anchor, count: -1 }), bridgePlatform()) ?? "", /malformed/);
  assert.match(runBridgeSync(admissionJournalProblem(root, { ...anchor, path: "../elsewhere" }), bridgePlatform()) ?? "", /malformed/);
});

test("run record: --record refuses to bind an anchor to a damaged journal", () => {
  const { root, file } = journalWith(2);
  fs.appendFileSync(file, "{\"half\":");
  assert.throws(() => runBridgeSync(admissionJournalAnchorForRecord(root), bridgePlatform()), /GXT_ADMISSION_JOURNAL_INVALID|does not verify/);
});

test("run record: a journal problem is a mismatch finding (GXT_RUN_RECORD_MISMATCH)", () => {
  const record: RunRecord = {
    schema: RUN_RECORD_SCHEMA,
    kind: "verify",
    msn_id: "MSN-0386",
    mission_path: "m.yaml",
    head: "a".repeat(40),
    tree: "b".repeat(40),
    law_sha256: "c".repeat(64),
    checks: [],
    status: "PASS",
    issued_at: "2026-11-16T00:00:00.000Z",
    admission_journal: { path: ADMISSION_JOURNAL_REL, count: 3, head_digest: "d".repeat(64) },
  };
  const base = { msnId: "MSN-0386", missionPath: "m.yaml", lawSha256: "c".repeat(64), headIsAncestor: true, changedSinceHead: [] };
  assert.equal(evaluateRunRecord(record, { ...base, admissionJournalProblem: null }), null);
  const finding = evaluateRunRecord(record, { ...base, admissionJournalProblem: "truncated at record 2" });
  assert.equal(finding?.kind, "mismatch");
  assert.match(finding?.reason ?? "", /admission journal/);
});

test("the broker's journal is the one the run record binds", async () => {
  const { root, outside } = brokerRepo();
  const { broker } = openBroker(root, writePolicy(path.join(outside, "policy.json")));
  await runBridgePromise(broker.handle(writeMessage(broker, root, "a.txt", "x")), PlatformLive);
  assert.equal(runBridgeSync(admissionJournalAnchorForRecord(root), bridgePlatform())?.count, 3);
});

// --- review round (PR #370): short writes, the denial budget, and the anchor where no journal exists ------------------

function denialReceipt(i: number): Parameters<AdmissionJournalFile["append"]>[0] {
  return {
    schema: "opengantry.admission-receipt.v1",
    receiptKind: "decision",
    operationId: `op-d${i}`,
    attemptId: "at-1",
    requestDigest: "a".repeat(64),
    actorIdentity: { harness: "claude-code", sessionId: "s", taskId: "t" },
    capabilityId: null,
    observedLevel: "unsupported",
    decision: "deny",
    decisionDigest: "b".repeat(64),
    policyRuleIds: ["broker-nonce-unknown"],
    reasonCodes: ["permit_unknown"],
    resolvedPolicyDigest: null,
    acceptedContractDigest: "c".repeat(64),
  };
}

test("a short write (ENOSPC after part of the line) is cut back and refused, never fsynced as durable", () => {
  const { root } = brokerRepo();
  const file = runBridgeSync(admissionJournalPath(root), bridgePlatform())!;
  let calls = 0;
  const write = (fd: number, buf: Buffer, off: number, len: number): number => {
    calls += 1;
    if (calls === 2) return fs.writeSync(fd, buf, off, Math.floor(len / 2));
    if (calls === 3) throw Object.assign(new Error("no space"), { code: "ENOSPC" });
    return fs.writeSync(fd, buf, off, len);
  };
  const { journal } = runBridgeSync(AdmissionJournalFile.open(file, { write }), bridgePlatform());
  runBridgeSync(journal.append(receipt(0)), bridgePlatform());
  const before = fs.statSync(file).size;
  assert.throws(() => runBridgeSync(journal.append(receipt(1)), bridgePlatform()), (e: unknown) => isAdmissionJournalRefusal(e) && e.gxtCode === "GXT_ADMISSION_JOURNAL_IO" && /ENOSPC/.test(e.message));
  assert.equal(fs.statSync(file).size, before, "the partial line was cut back");
  assert.equal(journal.anchor.count, 1);
  assert.equal(journal.brokenReason, null, "a cut-back journal stays usable");
  runBridgeSync(journal.append(receipt(2)), bridgePlatform());
  const verdict = verifyAdmissionJournal(fs.readFileSync(file, "utf8"));
  assert.equal(verdict.ok && verdict.count, 2);
});

test("a write that makes no progress is refused and leaves the journal unchanged", () => {
  const { root } = brokerRepo();
  const file = runBridgeSync(admissionJournalPath(root), bridgePlatform())!;
  const { journal } = runBridgeSync(AdmissionJournalFile.open(file, { write: () => 0 }), bridgePlatform());
  assert.throws(() => runBridgeSync(journal.append(receipt(0)), bridgePlatform()), (e: unknown) => isAdmissionJournalRefusal(e) && /ESHORTWRITE|short write/.test(e.message));
  assert.equal(fs.existsSync(file) ? fs.statSync(file).size : 0, 0);
});

test("refusal receipts have their own budget: once spent they are refused, and dispatch records still fit", () => {
  const { root } = brokerRepo();
  const file = runBridgeSync(admissionJournalPath(root), bridgePlatform())!;
  const { journal } = runBridgeSync(AdmissionJournalFile.open(file, { denialMaxBytes: 2500, maxBytes: 64 * 1024 }), bridgePlatform());
  let denied = 0;
  assert.throws(() => {
    for (;;) runBridgeSync(journal.append(denialReceipt((denied += 1))), bridgePlatform());
  }, (e: unknown) => isAdmissionJournalRefusal(e) && e.gxtCode === "GXT_ADMISSION_JOURNAL_DENIAL_FULL");
  assert.equal(journal.denialBudgetExhausted, true);
  assert.ok(journal.budgets.denialBytes <= 2500);
  assert.equal(journal.hasRoomForNewDispatch(), true, "the dispatch budget is untouched");
  runBridgeSync(journal.append(receipt(1)), bridgePlatform());
  runBridgeSync(journal.append(receipt(2), { reserve: true }), bridgePlatform());
  const reopened = runBridgeSync(AdmissionJournalFile.open(file, { denialMaxBytes: 2500 }), bridgePlatform());
  assert.deepEqual(reopened.journal.budgets, journal.budgets, "both budgets are recounted from the file");
});

test("anchor (owner decision (a)): a clone without an admission dir is labelled not verified here, never failed or verified", () => {
  const { root } = journalWith(2);
  const anchor = runBridgeSync(admissionJournalAnchorForRecord(root), bridgePlatform())!;
  const { root: clone } = brokerRepo();
  const check = runBridgeSync(checkAdmissionJournalAnchor(clone, anchor), bridgePlatform());
  assert.equal(check.status, "not_verified_here");
  assert.match(check.status === "not_verified_here" ? check.detail : "", /anchors 2 admission journal records/);
  assert.equal(runBridgeSync(admissionJournalProblem(clone, anchor), bridgePlatform()), null);
});

test("anchor: its format is checked strictly even where the journal cannot be", () => {
  const { root } = brokerRepo();
  const good = { path: ADMISSION_JOURNAL_REL, count: 2, head_digest: "d".repeat(64) };
  assert.equal(runBridgeSync(checkAdmissionJournalAnchor(root, good), bridgePlatform()).status, "not_verified_here");
  for (const bad of [
    { ...good, extra: 1 },
    { ...good, count: 1.5 },
    { ...good, count: "2" },
    { ...good, count: -1 },
    { ...good, head_digest: "D".repeat(64) },
    { ...good, head_digest: "d".repeat(63) },
    { path: ADMISSION_JOURNAL_REL, count: 2 },
    [good],
    null,
  ]) {
    assert.equal(runBridgeSync(checkAdmissionJournalAnchor(root, bad), bridgePlatform()).status, "mismatch", JSON.stringify(bad));
  }
});

test("anchor: a local journal truncated, or an admission dir whose journal was deleted, still fails", () => {
  const { root, file } = journalWith(3);
  const anchor = runBridgeSync(admissionJournalAnchorForRecord(root), bridgePlatform())!;
  const lines = fs.readFileSync(file, "utf8").split("\n").filter(Boolean);
  fs.writeFileSync(file, `${lines.slice(0, 1).join("\n")}\n`);
  assert.equal(runBridgeSync(checkAdmissionJournalAnchor(root, anchor), bridgePlatform()).status, "mismatch");
  fs.rmSync(file);
  assert.equal(runBridgeSync(checkAdmissionJournalAnchor(root, anchor), bridgePlatform()).status, "mismatch", "the admission dir exists, its journal is gone");
});

test("anchor: an admission dir removed on a host where a broker served the repository fails, not 'not verified here'", () => {
  const { root, file } = journalWith(2);
  const anchor = runBridgeSync(admissionJournalAnchorForRecord(root), bridgePlatform())!;
  fs.rmSync(path.dirname(file), { recursive: true });
  const saved = process.env.GANTRY_STATE_DIR;
  const state = fs.mkdtempSync(path.join(os.tmpdir(), "og-state-"));
  process.env.GANTRY_STATE_DIR = state;
  try {
    assert.equal(runBridgeSync(checkAdmissionJournalAnchor(root, anchor), bridgePlatform()).status, "not_verified_here");
    fs.mkdirSync(brokerStateDir(root, path.dirname(path.dirname(path.dirname(file)))), { recursive: true });
    const check = runBridgeSync(checkAdmissionJournalAnchor(root, anchor), bridgePlatform());
    assert.equal(check.status, "mismatch");
    assert.match(check.status === "mismatch" ? check.problem : "", /broker served this repository/);
  } finally {
    if (saved === undefined) delete process.env.GANTRY_STATE_DIR;
    else process.env.GANTRY_STATE_DIR = saved;
  }
});

/** A repository with a mission that has no trace rows (judged by its run record) and a verify phase context for it. */
function phaseRepo() {
  const msn = "MSN-0991";
  const planner = "planner@example.com";
  const missionRel = `.gitagent/missions/${msn}.yaml`;
  // The temp base is os.tmpdir(): CI runs the tests without the tmpdir preload, where TMPDIR may be unset.
  const dest = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "og-anchor-phase-")));
  copyMissionSchema(path.join(getRepoRoot(), ".gitagent", "planner"), path.join(dest, ".gitagent", "planner"));
  writeManifest(dest, { ui: { trust_threshold: "Tier-1", tmvc_roots: ["src/"], forbidden_zones: [] } });
  fs.mkdirSync(path.join(dest, path.dirname(REL_PLANNER_ALLOWLIST)), { recursive: true });
  fs.writeFileSync(path.join(dest, REL_PLANNER_ALLOWLIST), `${planner}\n`);
  fs.mkdirSync(path.join(dest, ".gitagent", "missions"), { recursive: true });
  fs.writeFileSync(path.join(dest, missionRel), `msn_id: ${msn}\nskill_key: ui\ngate_command: echo OK\ngate_success_substring: OK\ntrace_rows: []\n`);
  gitInitCommit(dest, `[${msn}] Legislate`, planner);
  const ctx = async () => ({ root: dest, manifest: await runTest(loadManifestEffect(dest), PlatformLive), mission: runBridgeSync(parseMissionFile(dest, missionRel), bridgePlatform()), options: {}, executorLogPath: path.join(dest, "EXECUTOR_LOG.md") });
  const recordFile = path.join(dest, ".gitagent", "runs", `${msn}.json`);
  const record = async (): Promise<void> => {
    runBridgeSync(writeRunRecord(await ctx(), msn, { command: "echo OK", exit: 0, durationMs: 1, logText: "OK\n" }), bridgePlatform());
    gitCommit(dest, `[${msn}] Run record`, planner);
  };
  return { msn, planner, dest, ctx, recordFile, record };
}

test("verify's run-record phase: an anchor not verifiable here passes with a visible label; a broken local journal fails", async () => {
  const { msn, dest, ctx, recordFile, record } = phaseRepo();
  // A record written where a journal exists carries its anchor.
  const { journal } = runBridgeSync(AdmissionJournalFile.open(runBridgeSync(admissionJournalPath(dest), bridgePlatform())!), bridgePlatform());
  runBridgeSync(journal.append(receipt(0)), bridgePlatform());
  runBridgeSync(journal.append(receipt(1)), bridgePlatform());
  await record();
  assert.equal((JSON.parse(fs.readFileSync(recordFile, "utf8")) as RunRecord).admission_journal?.count, 2);
  assert.deepEqual(runBridgeSync(evaluateRunRecordPhase(await ctx(), msn), bridgePlatform()), { kind: "ok", recordPath: `.gitagent/runs/${msn}.json`, notes: [] }, "verified where the journal lives");

  // The same record in a clone without the admission dir: passes, labelled.
  const admissionDir = path.dirname(runBridgeSync(admissionJournalPath(dest), bridgePlatform())!);
  const moved = `${admissionDir}.moved`;
  fs.renameSync(admissionDir, moved);
  const labelled = runBridgeSync(evaluateRunRecordPhase(await ctx(), msn), bridgePlatform());
  assert.equal(labelled.kind, "ok");
  assert.match(labelled.kind === "ok" ? (labelled.notes[0] ?? "") : "", new RegExp(`^${ADMISSION_JOURNAL_NOT_VERIFIED_LABEL} \\(`));

  // Back, but truncated: fails.
  fs.renameSync(moved, admissionDir);
  const file = runBridgeSync(admissionJournalPath(dest), bridgePlatform())!;
  fs.writeFileSync(file, `${fs.readFileSync(file, "utf8").split("\n")[0]}\n`);
  const failed = runBridgeSync(evaluateRunRecordPhase(await ctx(), msn), bridgePlatform());
  assert.equal(failed.kind, "fail");
  assert.match(failed.kind === "fail" ? failed.failure.message : "", /RUN RECORD MISMATCH: the admission journal does not match/);
});

// --- review round 2 (PR #370) ---------------------------------------------------------------------------------------

const isRoot = process.getuid?.() === 0;

/** Run `fn` with environment variables set (undefined unsets), restored afterwards. */
async function withEnv<T>(vars: Record<string, string | undefined>, fn: () => Promise<T>): Promise<T> {
  const saved = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
  for (const [k, v] of Object.entries(vars)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    return await fn();
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

/** A fresh, empty home and state dir, so neither the real home nor the preload's state dir shows a broker. */
function freshHomeAndState(): { HOME: string; GANTRY_STATE_DIR: string } {
  return { HOME: fs.mkdtempSync(path.join(os.tmpdir(), "og-home-")), GANTRY_STATE_DIR: fs.mkdtempSync(path.join(os.tmpdir(), "og-state-")) };
}

const gitDirOf = (root: string): string => path.dirname(path.dirname(path.dirname(runBridgeSync(admissionJournalPath(root), bridgePlatform())!)));

test("anchor removed: a run record without admission_journal fails where the local admission journal exists", async () => {
  const { msn, dest, ctx, recordFile, planner } = phaseRepo();
  await withEnv(freshHomeAndState(), async () => {
    const { journal } = runBridgeSync(AdmissionJournalFile.open(runBridgeSync(admissionJournalPath(dest), bridgePlatform())!), bridgePlatform());
    runBridgeSync(journal.append(receipt(0)), bridgePlatform());
    runBridgeSync(writeRunRecord(await ctx(), msn, { command: "echo OK", exit: 0, durationMs: 1, logText: "OK\n" }), bridgePlatform());
    const rec = JSON.parse(fs.readFileSync(recordFile, "utf8")) as RunRecord;
    assert.equal(rec.admission_journal?.count, 1);
    delete rec.admission_journal;
    fs.writeFileSync(recordFile, `${JSON.stringify(rec, null, 2)}\n`);
    gitCommit(dest, `[${msn}] Run record`, planner);
    const out = runBridgeSync(evaluateRunRecordPhase(await ctx(), msn), bridgePlatform());
    assert.equal(out.kind, "fail", JSON.stringify(out));
    assert.match(out.kind === "fail" ? out.failure.message : "", /RUN RECORD MISMATCH: .*no admission_journal anchor/);
  });
});

test("anchor removed: a run record without admission_journal fails where this user's state dir shows a broker served the repository", async () => {
  const { msn, dest, ctx, record } = phaseRepo();
  const env = freshHomeAndState();
  await withEnv(env, async () => {
    await record();
    fs.mkdirSync(brokerStateDir(dest, gitDirOf(dest)), { recursive: true });
    const out = runBridgeSync(evaluateRunRecordPhase(await ctx(), msn), bridgePlatform());
    assert.equal(out.kind, "fail", JSON.stringify(out));
    assert.match(out.kind === "fail" ? out.failure.message : "", /no admission_journal anchor.*broker served this repository/);
  });
});

test("no anchor and no local journal or broker state: the record passes without an admission warning", async () => {
  const { msn, ctx, record } = phaseRepo();
  await withEnv(freshHomeAndState(), async () => {
    await record();
    const out = runBridgeSync(evaluateRunRecordPhase(await ctx(), msn), bridgePlatform());
    assert.equal(out.kind, "ok", JSON.stringify(out));
    assert.deepEqual(out.kind === "ok" && out.notes, []);
  });
});

test("a broker that served the repository but journaled nothing: --record writes a count-0 anchor, which verifies", async () => {
  const { msn, dest, ctx, recordFile, record } = phaseRepo();
  await withEnv(freshHomeAndState(), async () => {
    // As a broker that served and journaled nothing leaves it: its state dir, and an admission dir without a journal.
    fs.mkdirSync(brokerStateDir(dest, gitDirOf(dest)), { recursive: true });
    runBridgeSync(AdmissionJournalFile.open(runBridgeSync(admissionJournalPath(dest), bridgePlatform())!), bridgePlatform());
    assert.equal(fs.existsSync(runBridgeSync(admissionJournalPath(dest), bridgePlatform())!), false);
    await record();
    const rec = JSON.parse(fs.readFileSync(recordFile, "utf8")) as RunRecord;
    assert.deepEqual(rec.admission_journal, { path: ADMISSION_JOURNAL_REL, count: 0, head_digest: "0".repeat(64) });
    assert.deepEqual(runBridgeSync(evaluateRunRecordPhase(await ctx(), msn), bridgePlatform()), { kind: "ok", recordPath: `.gitagent/runs/${msn}.json`, notes: [] });
    // With the admission dir gone, the zero-record anchor still holds where the broker served.
    fs.rmSync(path.dirname(runBridgeSync(admissionJournalPath(dest), bridgePlatform())!), { recursive: true });
    assert.deepEqual(runBridgeSync(evaluateRunRecordPhase(await ctx(), msn), bridgePlatform()), { kind: "ok", recordPath: `.gitagent/runs/${msn}.json`, notes: [] });
  });
});

test("anchor: an admission dir that cannot be read (EACCES) is a mismatch, never 'absent'", { skip: isRoot ? "root ignores directory permissions" : false }, async () => {
  const { root, file } = journalWith(2);
  const anchor = runBridgeSync(admissionJournalAnchorForRecord(root), bridgePlatform())!;
  const opengantry = path.dirname(path.dirname(file));
  await withEnv(freshHomeAndState(), async () => {
    fs.chmodSync(opengantry, 0o000);
    try {
      const check = runBridgeSync(checkAdmissionJournalAnchor(root, anchor), bridgePlatform());
      assert.equal(check.status, "mismatch", JSON.stringify(check));
      assert.match(check.status === "mismatch" ? check.problem : "", /EACCES/);
    } finally {
      fs.chmodSync(opengantry, 0o700);
    }
  });
});

test("anchor: GANTRY_STATE_DIR set elsewhere does not hide a broker recorded in the default ~/.opengantry", async () => {
  const { root, file } = journalWith(2);
  const anchor = runBridgeSync(admissionJournalAnchorForRecord(root), bridgePlatform())!;
  fs.rmSync(path.dirname(file), { recursive: true });
  const env = freshHomeAndState();
  await withEnv(env, async () => {
    assert.equal(runBridgeSync(checkAdmissionJournalAnchor(root, anchor), bridgePlatform()).status, "not_verified_here");
    // The broker ran with the default state dir; verify now runs with an override pointing elsewhere.
    await withEnv({ GANTRY_STATE_DIR: undefined }, async () => fs.mkdirSync(brokerStateDir(root, gitDirOf(root)), { recursive: true }));
    const check = runBridgeSync(checkAdmissionJournalAnchor(root, anchor), bridgePlatform());
    assert.equal(check.status, "mismatch", JSON.stringify(check));
    assert.match(check.status === "mismatch" ? check.problem : "", /broker served this repository/);
  });
});

test("anchor: a state dir that cannot be searched (EACCES) is a failure, not 'no broker ran here'", { skip: isRoot ? "root ignores directory permissions" : false }, async () => {
  const { root, file } = journalWith(2);
  const anchor = runBridgeSync(admissionJournalAnchorForRecord(root), bridgePlatform())!;
  fs.rmSync(path.dirname(file), { recursive: true });
  const env = freshHomeAndState();
  const admission = path.join(env.GANTRY_STATE_DIR, "admission");
  fs.mkdirSync(admission);
  await withEnv(env, async () => {
    fs.chmodSync(admission, 0o000);
    try {
      const check = runBridgeSync(checkAdmissionJournalAnchor(root, anchor), bridgePlatform());
      assert.equal(check.status, "mismatch", JSON.stringify(check));
      assert.match(check.status === "mismatch" ? check.problem : "", /EACCES/);
    } finally {
      fs.chmodSync(admission, 0o700);
    }
  });
});
