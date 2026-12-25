import { runTest } from "#core/testing/run-test.js";
import { PlatformLive } from "#git/platform.js";
import { Effect } from "effect";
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
import { ADMISSION_JOURNAL_NOT_VERIFIED_LABEL, admissionJournalAnchorForRecord, admissionJournalProblem, assertCleanTreeForRecord, checkAdmissionJournalAnchor, evaluateRunRecordPhase, writeRunRecord } from "#missions/mission-verify/run-record.js";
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

async function journalWith(n: number): Promise<{ root: string; file: string; journal: AdmissionJournalFile }> {
  const { root } = brokerRepo();
  const file = (await runTest(admissionJournalPath(root), PlatformLive))!;
  const { journal } = await runTest(AdmissionJournalFile.open(file), PlatformLive);
  for (let i = 0; i < n; i += 1) await runTest(journal.append(receipt(i)), PlatformLive);
  return { root, file, journal };
}

test("the journal lives under the git dir and every appended line verifies", async () => {
  const { root, file, journal } = await journalWith(3);
  assert.equal(file, path.join(fs.realpathSync(path.join(root, ".git")), ...ADMISSION_JOURNAL_REL.split("/")));
  const verdict = verifyAdmissionJournal(fs.readFileSync(file, "utf8"), journal.anchor);
  assert.equal(verdict.ok, true);
  assert.equal(journal.anchor.count, 3);
  assert.equal((fs.statSync(file).mode & 0o777).toString(8), "600");
});

test("a lock held by someone else is waited for and then refused; it is never taken over", async () => {
  const { file, journal } = await journalWith(1);
  const lock = `${file}.lock`;
  fs.writeFileSync(lock, "someone else\n");
  const reopened = AdmissionJournalFile.open;
  await assert.rejects(async () => runTest(withAdmissionJournalLock(file, Effect.succeed(1), 50), PlatformLive), (e: unknown) => isAdmissionJournalRefusal(e) && e.gxtCode === "GXT_ADMISSION_JOURNAL_LOCKED");
  await assert.rejects(async () => runTest(reopened(file, { lockWaitMs: 50 }), PlatformLive), /locked/);
  assert.equal(fs.readFileSync(lock, "utf8"), "someone else\n", "the foreign lock is left in place");
  fs.rmSync(lock);
  await runTest(journal.append(receipt(9)), PlatformLive);
  assert.equal(fs.existsSync(lock), false, "our own lock is released");
});

test("opening a journal that does not verify is refused, never repaired", async () => {
  const { file } = await journalWith(2);
  const lines = fs.readFileSync(file, "utf8").split("\n");
  fs.writeFileSync(file, `${lines[1]}\n${lines[0]}\n`);
  await assert.rejects(async () => runTest(AdmissionJournalFile.open(file), PlatformLive), (e: unknown) => isAdmissionJournalRefusal(e) && e.gxtCode === "GXT_ADMISSION_JOURNAL_INVALID");
});

test("the cap refuses new records, lets an outcome use the reserve, and drops nothing", async () => {
  const { root } = brokerRepo();
  const file = (await runTest(admissionJournalPath(root), PlatformLive))!;
  const oneRecord = Buffer.byteLength(fs.readFileSync((await journalWith(1)).file, "utf8"));
  const { journal } = await runTest(AdmissionJournalFile.open(file, { maxBytes: oneRecord + 10, reserveBytes: 2 * oneRecord }), PlatformLive);
  await runTest(journal.append(receipt(0)), PlatformLive);
  await assert.rejects(async () => runTest(journal.append(receipt(1)), PlatformLive), (e: unknown) => isAdmissionJournalRefusal(e) && e.gxtCode === "GXT_ADMISSION_JOURNAL_FULL");
  await runTest(journal.append(receipt(1), { reserve: true }), PlatformLive);
  assert.equal(verifyAdmissionJournal(fs.readFileSync(file, "utf8")).ok, true);
  assert.equal(journal.anchor.count, 2);
  assert.equal(journal.hasRoomForNewDispatch(), false);
});

test("run record: the anchor binds the journal; a later append still matches", async () => {
  const { root, journal } = await journalWith(2);
  const anchor = await runTest(admissionJournalAnchorForRecord(root), PlatformLive);
  assert.deepEqual(anchor, { path: ADMISSION_JOURNAL_REL, count: 2, head_digest: journal.anchor.headDigest });
  await runTest(journal.append(receipt(5)), PlatformLive);
  assert.equal(await runTest(admissionJournalProblem(root, anchor), PlatformLive), null);
});

test("run record: no journal, no anchor (the field stays absent)", async () => {
  const { root } = brokerRepo();
  assert.equal(await runTest(admissionJournalAnchorForRecord(root), PlatformLive), undefined);
});

test("run record: verify detects a journal truncated at a record boundary", async () => {
  const { root, file } = await journalWith(3);
  const anchor = await runTest(admissionJournalAnchorForRecord(root), PlatformLive);
  const lines = fs.readFileSync(file, "utf8").split("\n").filter(Boolean);
  fs.writeFileSync(file, `${lines.slice(0, 2).join("\n")}\n`);
  assert.match(await runTest(admissionJournalProblem(root, anchor), PlatformLive) ?? "", /truncated/);
});

test("run record: verify detects a journal rewritten from genesis with the same count", async () => {
  const { root, file } = await journalWith(3);
  const anchor = await runTest(admissionJournalAnchorForRecord(root), PlatformLive);
  fs.rmSync(file);
  const { journal } = await runTest(AdmissionJournalFile.open(file), PlatformLive);
  for (let i = 10; i < 13; i += 1) await runTest(journal.append(receipt(i)), PlatformLive);
  assert.match(await runTest(admissionJournalProblem(root, anchor), PlatformLive) ?? "", /anchor_mismatch/);
});

test("run record: verify detects a deleted journal and a malformed anchor field", async () => {
  const { root, file } = await journalWith(1);
  const anchor = (await runTest(admissionJournalAnchorForRecord(root), PlatformLive))!;
  fs.rmSync(file);
  assert.match(await runTest(admissionJournalProblem(root, anchor), PlatformLive) ?? "", /missing/);
  assert.match(await runTest(admissionJournalProblem(root, { ...anchor, count: -1 }), PlatformLive) ?? "", /malformed/);
  assert.match(await runTest(admissionJournalProblem(root, { ...anchor, path: "../elsewhere" }), PlatformLive) ?? "", /malformed/);
});

test("run record: --record refuses to bind an anchor to a damaged journal", async () => {
  const { root, file } = await journalWith(2);
  fs.appendFileSync(file, "{\"half\":");
  await assert.rejects(async () => runTest(admissionJournalAnchorForRecord(root), PlatformLive), /GXT_ADMISSION_JOURNAL_INVALID|does not verify/);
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
    checks: [{ name: "gate", command: "echo OK", exit: 0, duration_ms: 1, output_sha256: "0".repeat(64) }],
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
  const { broker } = await openBroker(root, writePolicy(path.join(outside, "policy.json")));
  await runTest(broker.handle(writeMessage(broker, root, "a.txt", "x")), PlatformLive);
  assert.equal((await runTest(admissionJournalAnchorForRecord(root), PlatformLive))?.count, 3);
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

test("a short write (ENOSPC after part of the line) is cut back and refused, never fsynced as durable", async () => {
  const { root } = brokerRepo();
  const file = (await runTest(admissionJournalPath(root), PlatformLive))!;
  let calls = 0;
  const write = (fd: number, buf: Buffer, off: number, len: number): number => {
    calls += 1;
    if (calls === 2) return fs.writeSync(fd, buf, off, Math.floor(len / 2));
    if (calls === 3) throw Object.assign(new Error("no space"), { code: "ENOSPC" });
    return fs.writeSync(fd, buf, off, len);
  };
  const { journal } = await runTest(AdmissionJournalFile.open(file, { write }), PlatformLive);
  await runTest(journal.append(receipt(0)), PlatformLive);
  const before = fs.statSync(file).size;
  await assert.rejects(async () => runTest(journal.append(receipt(1)), PlatformLive), (e: unknown) => isAdmissionJournalRefusal(e) && e.gxtCode === "GXT_ADMISSION_JOURNAL_IO" && /ENOSPC/.test(e.message));
  assert.equal(fs.statSync(file).size, before, "the partial line was cut back");
  assert.equal(journal.anchor.count, 1);
  assert.equal(journal.brokenReason, null, "a cut-back journal stays usable");
  await runTest(journal.append(receipt(2)), PlatformLive);
  const verdict = verifyAdmissionJournal(fs.readFileSync(file, "utf8"));
  assert.equal(verdict.ok && verdict.count, 2);
});

test("a write that makes no progress is refused and leaves the journal unchanged", async () => {
  const { root } = brokerRepo();
  const file = (await runTest(admissionJournalPath(root), PlatformLive))!;
  const { journal } = await runTest(AdmissionJournalFile.open(file, { write: () => 0 }), PlatformLive);
  await assert.rejects(async () => runTest(journal.append(receipt(0)), PlatformLive), (e: unknown) => isAdmissionJournalRefusal(e) && /ESHORTWRITE|short write/.test(e.message));
  assert.equal(fs.existsSync(file) ? fs.statSync(file).size : 0, 0);
});

test("refusal receipts have their own budget: once spent they are refused, and dispatch records still fit", async () => {
  const { root } = brokerRepo();
  const file = (await runTest(admissionJournalPath(root), PlatformLive))!;
  const { journal } = await runTest(AdmissionJournalFile.open(file, { denialMaxBytes: 2500, maxBytes: 64 * 1024 }), PlatformLive);
  let denied = 0;
  await assert.rejects(async () => {
    for (;;) await runTest(journal.append(denialReceipt((denied += 1))), PlatformLive);
  }, (e: unknown) => isAdmissionJournalRefusal(e) && e.gxtCode === "GXT_ADMISSION_JOURNAL_DENIAL_FULL");
  assert.equal(journal.denialBudgetExhausted, true);
  assert.ok(journal.budgets.denialBytes <= 2500);
  assert.equal(journal.hasRoomForNewDispatch(), true, "the dispatch budget is untouched");
  await runTest(journal.append(receipt(1)), PlatformLive);
  await runTest(journal.append(receipt(2), { reserve: true }), PlatformLive);
  const reopened = await runTest(AdmissionJournalFile.open(file, { denialMaxBytes: 2500 }), PlatformLive);
  assert.deepEqual(reopened.journal.budgets, journal.budgets, "both budgets are recounted from the file");
});

test("anchor (owner decision (a)): a clone without an admission dir is labelled not verified here, never failed or verified", async () => {
  const { root } = await journalWith(2);
  const anchor = (await runTest(admissionJournalAnchorForRecord(root), PlatformLive))!;
  const { root: clone } = brokerRepo();
  const check = await runTest(checkAdmissionJournalAnchor(clone, anchor), PlatformLive);
  assert.equal(check.status, "not_verified_here");
  assert.match(check.status === "not_verified_here" ? check.detail : "", /anchors 2 admission journal records/);
  assert.equal(await runTest(admissionJournalProblem(clone, anchor), PlatformLive), null);
});

test("anchor: its format is checked strictly even where the journal cannot be", async () => {
  const { root } = brokerRepo();
  const good = { path: ADMISSION_JOURNAL_REL, count: 2, head_digest: "d".repeat(64) };
  assert.equal((await runTest(checkAdmissionJournalAnchor(root, good), PlatformLive)).status, "not_verified_here");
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
    assert.equal((await runTest(checkAdmissionJournalAnchor(root, bad), PlatformLive)).status, "mismatch", JSON.stringify(bad));
  }
});

test("anchor: a local journal truncated, or an admission dir whose journal was deleted, still fails", async () => {
  const { root, file } = await journalWith(3);
  const anchor = (await runTest(admissionJournalAnchorForRecord(root), PlatformLive))!;
  const lines = fs.readFileSync(file, "utf8").split("\n").filter(Boolean);
  fs.writeFileSync(file, `${lines.slice(0, 1).join("\n")}\n`);
  assert.equal((await runTest(checkAdmissionJournalAnchor(root, anchor), PlatformLive)).status, "mismatch");
  fs.rmSync(file);
  assert.equal((await runTest(checkAdmissionJournalAnchor(root, anchor), PlatformLive)).status, "mismatch", "the admission dir exists, its journal is gone");
});

test("anchor: an admission dir removed on a host where a broker served the repository fails, not 'not verified here'", async () => {
  const { root, file } = await journalWith(2);
  const anchor = (await runTest(admissionJournalAnchorForRecord(root), PlatformLive))!;
  fs.rmSync(path.dirname(file), { recursive: true });
  const saved = process.env.GANTRY_STATE_DIR;
  const state = fs.mkdtempSync(path.join(os.tmpdir(), "og-state-"));
  process.env.GANTRY_STATE_DIR = state;
  try {
    assert.equal((await runTest(checkAdmissionJournalAnchor(root, anchor), PlatformLive)).status, "not_verified_here");
    fs.mkdirSync(brokerStateDir(root, path.dirname(path.dirname(path.dirname(file)))), { recursive: true });
    const check = await runTest(checkAdmissionJournalAnchor(root, anchor), PlatformLive);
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
  const ctx = async () => ({ root: dest, manifest: await runTest(loadManifestEffect(dest), PlatformLive), mission: await runTest(parseMissionFile(dest, missionRel), PlatformLive), options: {}, executorLogPath: path.join(dest, "EXECUTOR_LOG.md") });
  const recordFile = path.join(dest, ".gitagent", "runs", `${msn}.json`);
  const record = async (): Promise<void> => {
    await runTest(writeRunRecord(await ctx(), msn, { command: "echo OK", exit: 0, durationMs: 1, logText: "OK\n" }, await runTest(assertCleanTreeForRecord(dest, false), PlatformLive)), PlatformLive);
    gitCommit(dest, `[${msn}] Run record`, planner);
  };
  return { msn, planner, dest, ctx, recordFile, record };
}

test("verify's run-record phase: an anchor not verifiable here passes with a visible label; a broken local journal fails", async () => {
  const { msn, dest, ctx, recordFile, record } = phaseRepo();
  // A record written where a journal exists carries its anchor.
  const { journal } = await runTest(AdmissionJournalFile.open((await runTest(admissionJournalPath(dest), PlatformLive))!), PlatformLive);
  await runTest(journal.append(receipt(0)), PlatformLive);
  await runTest(journal.append(receipt(1)), PlatformLive);
  await record();
  assert.equal((JSON.parse(fs.readFileSync(recordFile, "utf8")) as RunRecord).admission_journal?.count, 2);
  assert.deepEqual(await runTest(evaluateRunRecordPhase(await ctx(), msn), PlatformLive), { kind: "ok", recordPath: `.gitagent/runs/${msn}.json`, notes: [] }, "verified where the journal lives");

  // The same record in a clone without the admission dir: passes, labelled.
  const admissionDir = path.dirname((await runTest(admissionJournalPath(dest), PlatformLive))!);
  const moved = `${admissionDir}.moved`;
  fs.renameSync(admissionDir, moved);
  const labelled = await runTest(evaluateRunRecordPhase(await ctx(), msn), PlatformLive);
  assert.equal(labelled.kind, "ok");
  assert.match(labelled.kind === "ok" ? (labelled.notes[0] ?? "") : "", new RegExp(`^${ADMISSION_JOURNAL_NOT_VERIFIED_LABEL} \\(`));

  // Back, but truncated: fails.
  fs.renameSync(moved, admissionDir);
  const file = (await runTest(admissionJournalPath(dest), PlatformLive))!;
  fs.writeFileSync(file, `${fs.readFileSync(file, "utf8").split("\n")[0]}\n`);
  const failed = await runTest(evaluateRunRecordPhase(await ctx(), msn), PlatformLive);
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

const gitDirOf = async (root: string): Promise<string> => path.dirname(path.dirname(path.dirname((await runTest(admissionJournalPath(root), PlatformLive))!)));

test("anchor removed: a run record without admission_journal fails where the local admission journal exists", async () => {
  const { msn, dest, ctx, recordFile, planner } = phaseRepo();
  await withEnv(freshHomeAndState(), async () => {
    const { journal } = await runTest(AdmissionJournalFile.open((await runTest(admissionJournalPath(dest), PlatformLive))!), PlatformLive);
    await runTest(journal.append(receipt(0)), PlatformLive);
    await runTest(writeRunRecord(await ctx(), msn, { command: "echo OK", exit: 0, durationMs: 1, logText: "OK\n" }, await runTest(assertCleanTreeForRecord(dest, false), PlatformLive)), PlatformLive);
    const rec = JSON.parse(fs.readFileSync(recordFile, "utf8")) as RunRecord;
    assert.equal(rec.admission_journal?.count, 1);
    delete rec.admission_journal;
    fs.writeFileSync(recordFile, `${JSON.stringify(rec, null, 2)}\n`);
    gitCommit(dest, `[${msn}] Run record`, planner);
    const out = await runTest(evaluateRunRecordPhase(await ctx(), msn), PlatformLive);
    assert.equal(out.kind, "fail", JSON.stringify(out));
    assert.match(out.kind === "fail" ? out.failure.message : "", /RUN RECORD MISMATCH: .*no admission_journal anchor/);
  });
});

test("anchor removed: a run record without admission_journal fails where this user's state dir shows a broker served the repository", async () => {
  const { msn, dest, ctx, record } = phaseRepo();
  const env = freshHomeAndState();
  await withEnv(env, async () => {
    await record();
    fs.mkdirSync(brokerStateDir(dest, await gitDirOf(dest)), { recursive: true });
    const out = await runTest(evaluateRunRecordPhase(await ctx(), msn), PlatformLive);
    assert.equal(out.kind, "fail", JSON.stringify(out));
    assert.match(out.kind === "fail" ? out.failure.message : "", /no admission_journal anchor.*broker served this repository/);
  });
});

test("no anchor and no local journal or broker state: the record passes without an admission warning", async () => {
  const { msn, ctx, record } = phaseRepo();
  await withEnv(freshHomeAndState(), async () => {
    await record();
    const out = await runTest(evaluateRunRecordPhase(await ctx(), msn), PlatformLive);
    assert.equal(out.kind, "ok", JSON.stringify(out));
    assert.deepEqual(out.kind === "ok" && out.notes, []);
  });
});

test("a broker that served the repository but journaled nothing: --record writes a count-0 anchor, which verifies", async () => {
  const { msn, dest, ctx, recordFile, record } = phaseRepo();
  await withEnv(freshHomeAndState(), async () => {
    // As a broker that served and journaled nothing leaves it: its state dir, and an admission dir without a journal.
    fs.mkdirSync(brokerStateDir(dest, await gitDirOf(dest)), { recursive: true });
    await runTest(AdmissionJournalFile.open((await runTest(admissionJournalPath(dest), PlatformLive))!), PlatformLive);
    assert.equal(fs.existsSync((await runTest(admissionJournalPath(dest), PlatformLive))!), false);
    await record();
    const rec = JSON.parse(fs.readFileSync(recordFile, "utf8")) as RunRecord;
    assert.deepEqual(rec.admission_journal, { path: ADMISSION_JOURNAL_REL, count: 0, head_digest: "0".repeat(64) });
    assert.deepEqual(await runTest(evaluateRunRecordPhase(await ctx(), msn), PlatformLive), { kind: "ok", recordPath: `.gitagent/runs/${msn}.json`, notes: [] });
    // With the admission dir gone, the zero-record anchor still holds where the broker served.
    fs.rmSync(path.dirname((await runTest(admissionJournalPath(dest), PlatformLive))!), { recursive: true });
    assert.deepEqual(await runTest(evaluateRunRecordPhase(await ctx(), msn), PlatformLive), { kind: "ok", recordPath: `.gitagent/runs/${msn}.json`, notes: [] });
  });
});

test("anchor: an admission dir that cannot be read (EACCES) is a mismatch, never 'absent'", { skip: isRoot ? "root ignores directory permissions" : false }, async () => {
  const { root, file } = await journalWith(2);
  const anchor = (await runTest(admissionJournalAnchorForRecord(root), PlatformLive))!;
  const opengantry = path.dirname(path.dirname(file));
  await withEnv(freshHomeAndState(), async () => {
    fs.chmodSync(opengantry, 0o000);
    try {
      const check = await runTest(checkAdmissionJournalAnchor(root, anchor), PlatformLive);
      assert.equal(check.status, "mismatch", JSON.stringify(check));
      assert.match(check.status === "mismatch" ? check.problem : "", /EACCES/);
    } finally {
      fs.chmodSync(opengantry, 0o700);
    }
  });
});

test("anchor: GANTRY_STATE_DIR set elsewhere does not hide a broker recorded in the default ~/.opengantry", async () => {
  const { root, file } = await journalWith(2);
  const anchor = (await runTest(admissionJournalAnchorForRecord(root), PlatformLive))!;
  fs.rmSync(path.dirname(file), { recursive: true });
  const env = freshHomeAndState();
  await withEnv(env, async () => {
    assert.equal((await runTest(checkAdmissionJournalAnchor(root, anchor), PlatformLive)).status, "not_verified_here");
    // The broker ran with the default state dir; verify now runs with an override pointing elsewhere.
    await withEnv({ GANTRY_STATE_DIR: undefined }, async () => fs.mkdirSync(brokerStateDir(root, await gitDirOf(root)), { recursive: true }));
    const check = await runTest(checkAdmissionJournalAnchor(root, anchor), PlatformLive);
    assert.equal(check.status, "mismatch", JSON.stringify(check));
    assert.match(check.status === "mismatch" ? check.problem : "", /broker served this repository/);
  });
});

test("anchor: a state dir that cannot be searched (EACCES) is a failure, not 'no broker ran here'", { skip: isRoot ? "root ignores directory permissions" : false }, async () => {
  const { root, file } = await journalWith(2);
  const anchor = (await runTest(admissionJournalAnchorForRecord(root), PlatformLive))!;
  fs.rmSync(path.dirname(file), { recursive: true });
  const env = freshHomeAndState();
  const admission = path.join(env.GANTRY_STATE_DIR, "admission");
  fs.mkdirSync(admission);
  await withEnv(env, async () => {
    fs.chmodSync(admission, 0o000);
    try {
      const check = await runTest(checkAdmissionJournalAnchor(root, anchor), PlatformLive);
      assert.equal(check.status, "mismatch", JSON.stringify(check));
      assert.match(check.status === "mismatch" ? check.problem : "", /EACCES/);
    } finally {
      fs.chmodSync(admission, 0o700);
    }
  });
});
