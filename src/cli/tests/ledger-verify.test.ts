import { getRepoRoot, gitOutput, gitRun } from "./test-git.js";
import { runBridgeSync } from "#core/run-bridge.js";
import { bridgePlatform } from "#git/bridge-platform.js";
import test from "node:test";
import assert from "node:assert/strict";
import { execSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { LEDGER_REF } from "#core/constants.js";
import type { Effect } from "effect";
import { isRefusal } from "#core/refusal.js";
import { runTest } from "#core/testing/run-test.js";
import { PlatformLive } from "#git/platform.js";
import type { Platform } from "#git/services.js";
import { GXT_ERROR } from "#core/error-codes.js";
import {
  buildLedgerEntry,
  entryHash,
  genesisPrevHash,
  type ReceiptLedgerPayload,
} from "#plane/ledger-entry.js";
import {
  casUpdateLedgerRef,
  commitLedgerEntry,
  readLedgerTip,
  verifyLedgerChain,
} from "#plane/ledger-chain.js";
import { appendLedgerEntry, appendLedgerIfEnabled, ledgerFailureLine } from "#missions/ledger/ledger-append.js";
import { gitInitCommit } from "./test-fixtures.js";
import { PLANNER_EMAIL } from "./test-shared.js";
import { appendLedgerFixture, writeLedgerEnabledConfig } from "./test-org-fixtures.js";

/** A ported plane Effect over the async platform (MSN-0446: inputs and expected values as in 4.x). */
const run = <A, E>(effect: Effect.Effect<A, E, Platform>): Promise<A> => runTest(effect, PlatformLive);

function freshRepo(): string {
  const dest = fs.mkdtempSync(path.join(os.tmpdir(), "og-ledger-"));
  fs.writeFileSync(path.join(dest, "README.md"), "ledger fixture\n", "utf8");
  gitInitCommit(dest, "chore: init", PLANNER_EMAIL);
  writeLedgerEnabledConfig(dest);
  return dest;
}

function commitBlobAsEntry(root: string, parent: string | null, body: string): string {
  const hashed = gitRun(root, ["hash-object", "-w", "--stdin"], { input: body });
  assert.equal(hashed.ok, true);
  const blob = hashed.stdout.trim();
  const tree = gitRun(root, ["mktree"], { input: `100644 blob ${blob}\tentry.json\n` });
  assert.equal(tree.ok, true);
  const args = ["commit-tree", tree.stdout.trim(), "-m", "corrupt-entry"];
  if (parent) args.push("-p", parent);
  const commit = gitRun(root, args);
  assert.equal(commit.ok, true);
  return commit.stdout.trim();
}

test("ledger-chain: refuses relative or empty root", async () => {
  await assert.rejects(run(readLedgerTip(".")), /absolute repo root/);
  await assert.rejects(run(readLedgerTip("")), /absolute repo root/);
});

test("ledger-chain: source never spawns git without gitRun -C", () => {
  const src = fs.readFileSync(path.join(getRepoRoot(), "packages/plane/src/ledger-chain.ts"), "utf8");
  assert.match(src, /function requireRoot/);
  assert.match(src, /gitRun\(/);
  assert.doesNotMatch(src, /spawnSync/);
  assert.doesNotMatch(src, /execSync\("git/);
});

test("ledger-verify: empty ref is ok", async () => {
  const dest = freshRepo();
  const report = await run(verifyLedgerChain(dest));
  assert.equal(report.ok, true);
  assert.equal(report.count, 0);
});

test("ledger-verify: an unreadable repository or non-commit ledger tip is an error", async () => {
  const root = freshRepo();
  try {
    assert.equal((await run(verifyLedgerChain(path.join(root, "absent")))).ok, false);
    const blob = gitRun(root, ["hash-object", "-w", "--stdin"], { input: "fixture" });
    assert.equal(gitRun(root, ["update-ref", LEDGER_REF, blob.stdout.trim()]).ok, true);
    assert.equal((await run(verifyLedgerChain(root))).ok, false);
    await assert.rejects(run(readLedgerTip(root)), /rev-parse/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("ledger-tip resolves a ref created between the commit and existence lookups", { skip: process.platform === "win32" }, async () => {
  const root = freshRepo();
  const expected = gitOutput(root, ["rev-parse", "HEAD"]).trim();
  assert.ok(expected);
  const bin = path.join(root, "bin");
  fs.mkdirSync(bin);
  const realGit = execSync("command -v git", { encoding: "utf8" }).trim();
  const shim = [
    "#!/bin/sh",
    'if [ "$3" = show-ref ] && [ "$4" = --exists ]; then',
    '  "$TEST_REAL_GIT" -C "$2" update-ref "$5" HEAD || exit 1',
    "fi",
    'exec "$TEST_REAL_GIT" "$@"',
  ].join("\n");
  fs.writeFileSync(path.join(bin, "git"), shim, { mode: 0o755 });
  const priorPath = process.env.PATH;
  const priorGit = process.env.TEST_REAL_GIT;
  try {
    process.env.TEST_REAL_GIT = realGit;
    process.env.PATH = bin + path.delimiter + priorPath;
    assert.equal(await run(readLedgerTip(root)), expected);
  } finally {
    if (priorGit === undefined) delete process.env.TEST_REAL_GIT;
    else process.env.TEST_REAL_GIT = priorGit;
    process.env.PATH = priorPath;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("ledger-verify: chained appends verify", async () => {
  const dest = freshRepo();
  appendLedgerFixture(dest, { msn_id: "MSN-0100" });
  appendLedgerFixture(dest, { msn_id: "MSN-0101" });
  const report = await run(verifyLedgerChain(dest));
  assert.equal(report.ok, true);
  assert.equal(report.count, 2);
  assert.equal(report.entries[1]?.prev_entry_hash, entryHash(report.entries[0]!));
});

test("ledger-verify: mismatched prev_entry_hash fails", async () => {
  const dest = freshRepo();
  const first = appendLedgerFixture(dest, { msn_id: "MSN-0100" });
  const tip = await run(readLedgerTip(dest));
  const bad = await run(buildLedgerEntry({
    kind: "receipt",
    msn_id: "MSN-0101",
    git_head: first.git_head,
    payload: { verify_status: "passed" },
    prev_entry_hash: genesisPrevHash(),
  }));
  const commit = await run(commitLedgerEntry(dest, bad, tip, false));
  assert.equal(await run(casUpdateLedgerRef(dest, commit, tip)), true);
  const report = await run(verifyLedgerChain(dest));
  assert.equal(report.ok, false);
  assert.ok(report.errors.some((e) => e.includes(GXT_ERROR.LEDGER_CHAIN_BROKEN)));
});

test("ledger-verify: rewritten ref to a non-entry commit fails", async () => {
  const dest = freshRepo();
  appendLedgerFixture(dest, { msn_id: "MSN-0100" });
  const head = gitOutput(dest, ["rev-parse", "HEAD"]).trim();
  assert.ok(head);
  gitRun(dest, ["update-ref", LEDGER_REF, head]);
  const report = await run(verifyLedgerChain(dest));
  assert.equal(report.ok, false);
});

test("ledger-verify: requireSignatures fails on unsigned commits", async () => {
  const dest = freshRepo();
  appendLedgerFixture(dest, { msn_id: "MSN-0100" });
  const report = await run(verifyLedgerChain(dest, LEDGER_REF, { requireSignatures: true }));
  assert.equal(report.ok, false);
  assert.ok(report.errors.some((e) => e.includes(GXT_ERROR.LEDGER_UNSIGNED)));
});

test("ledger-verify: CAS rejects stale expected-old then retry succeeds", async () => {
  const dest = freshRepo();
  const first = appendLedgerFixture(dest, { msn_id: "MSN-0100" });
  const tip = await run(readLedgerTip(dest));
  const a = await run(buildLedgerEntry({
    kind: "receipt",
    msn_id: "MSN-0101",
    git_head: first.git_head,
    payload: { verify_status: "passed", source: "a" },
    prev_entry_hash: entryHash(first),
  }));
  const b = await run(buildLedgerEntry({
    kind: "receipt",
    msn_id: "MSN-0102",
    git_head: first.git_head,
    payload: { verify_status: "passed", source: "b" },
    prev_entry_hash: entryHash(first),
  }));
  const ca = await run(commitLedgerEntry(dest, a, tip, false));
  const cb = await run(commitLedgerEntry(dest, b, tip, false));
  assert.equal(await run(casUpdateLedgerRef(dest, ca, tip)), true);
  assert.equal(await run(casUpdateLedgerRef(dest, cb, tip)), false);
  const retried = runBridgeSync(appendLedgerEntry(dest, {
    kind: "receipt",
    msn_id: "MSN-0103",
    payload: { verify_status: "passed", source: "retry" },
    sign: false,
  }), bridgePlatform());
  assert.equal(retried.msn_id, "MSN-0103");
  const report = await run(verifyLedgerChain(dest));
  assert.equal(report.ok, true);
  assert.equal(report.count, 3);
});

test("ledger-append: unreadable tip entry.json is LEDGER_CHAIN_BROKEN and does not append", async () => {
  const dest = freshRepo();
  appendLedgerFixture(dest, { msn_id: "MSN-0100" });
  const tip = await run(readLedgerTip(dest));
  assert.ok(tip);
  const corrupt = commitBlobAsEntry(dest, tip, "not-json\n");
  assert.equal(await run(casUpdateLedgerRef(dest, corrupt, tip)), true);
  assert.throws(
    () =>
      runBridgeSync(appendLedgerEntry(dest, {
        kind: "receipt",
        msn_id: "MSN-0101",
        payload: { verify_status: "passed" },
        sign: false,
      }), bridgePlatform()),
    (err: unknown) => isRefusal(err) && err.gxtCode === GXT_ERROR.LEDGER_CHAIN_BROKEN,
  );
  assert.equal(await run(readLedgerTip(dest)), corrupt);
});

test("ledger-append: CAS conflict retries then LEDGER_CAS_EXHAUSTED", () => {
  const dest = freshRepo();
  appendLedgerFixture(dest, { msn_id: "MSN-0100" });
  const bin = path.join(dest, "git-bin");
  fs.mkdirSync(bin);
  const realGit = execSync("which git", { encoding: "utf8" }).trim();
  fs.writeFileSync(
    path.join(bin, "git"),
    `#!/bin/sh
for a in "$@"; do
  if [ "$a" = "update-ref" ]; then
    echo "cas conflict" >&2
    exit 1
  fi
done
exec ${JSON.stringify(realGit)} "$@"
`,
    { mode: 0o755 },
  );
  const prevPath = process.env.PATH;
  process.env.PATH = `${bin}${path.delimiter}${prevPath ?? ""}`;
  try {
    assert.throws(
      () =>
        runBridgeSync(appendLedgerEntry(dest, {
          kind: "receipt",
          msn_id: "MSN-0101",
          payload: { verify_status: "passed" },
          sign: false,
        }), bridgePlatform()),
      (err: unknown) => isRefusal(err) && err.gxtCode === GXT_ERROR.LEDGER_CAS_EXHAUSTED,
    );
  } finally {
    process.env.PATH = prevPath;
  }
});

test("ledger-append (A3.1): through the sync bridge, a CAS that always loses makes 8 attempts and sleeps today's bounds between them", () => {
  const dest = freshRepo();
  appendLedgerFixture(dest, { msn_id: "MSN-0100" });
  const bin = path.join(dest, "git-bin");
  fs.mkdirSync(bin);
  const calls = path.join(dest, "update-ref.log");
  const realGit = execSync("which git", { encoding: "utf8" }).trim();
  fs.writeFileSync(
    path.join(bin, "git"),
    `#!/bin/sh
for a in "$@"; do
  if [ "$a" = "update-ref" ]; then
    echo x >> ${JSON.stringify(calls)}
    exit 1
  fi
done
exec ${JSON.stringify(realGit)} "$@"
`,
    { mode: 0o755 },
  );
  const prevPath = process.env.PATH;
  process.env.PATH = `${bin}${path.delimiter}${prevPath ?? ""}`;
  const started = Date.now();
  try {
    assert.throws(
      () => runBridgeSync(appendLedgerEntry(dest, { kind: "receipt", msn_id: "MSN-0101", payload: { verify_status: "passed" }, sign: false }), bridgePlatform()),
      (err: unknown) => isRefusal(err) && err.gxtCode === GXT_ERROR.LEDGER_CAS_EXHAUSTED,
    );
  } finally {
    process.env.PATH = prevPath;
  }
  const elapsed = Date.now() - started;
  assert.equal(fs.readFileSync(calls, "utf8").trim().split("\n").length, 8);
  // Seven sleeps of min(50·2ⁿ, 400) ms: 50 + 100 + 200 + 4 × 400 = 1950 ms at least.
  assert.ok(elapsed >= 1950, `slept ${String(elapsed)} ms, less than the 1950 ms the bounds require`);
});

test("ledger-chain: a pre-4.0 entry with org_id, repository_hash and its old payload still verifies (ADR-0061)", async () => {
  const dest = freshRepo();
  const legacyPayload = { verify_status: "attest_only", receipt_sha256: "a".repeat(64), signed: true } as ReceiptLedgerPayload;
  const legacy = {
    ...(await run(buildLedgerEntry({ kind: "receipt", msn_id: "MSN-0100", git_head: "h", payload: legacyPayload, prev_entry_hash: genesisPrevHash(), issued_at: "2026-01-01T00:00:00Z" }))),
    org_id: "org-a",
    repository_hash: "c".repeat(64),
  };
  assert.equal(await run(casUpdateLedgerRef(dest, await run(commitLedgerEntry(dest, legacy, null, false)), null)), true);
  const next = appendLedgerFixture(dest, { msn_id: "MSN-0101", payload: { verify_status: "passed", run_record_sha256: "b".repeat(64) } });
  assert.equal(next.prev_entry_hash, entryHash(legacy));
  const report = await run(verifyLedgerChain(dest));
  assert.equal(report.ok, true, report.errors.join("; "));
  assert.deepEqual(report.entries.map((e) => e.payload), [legacyPayload, { verify_status: "passed", run_record_sha256: "b".repeat(64) }]);
  assert.equal(report.entries[0]?.org_id, "org-a");
});

test("ledger-append: works without any org config and writes no org_id or repository_hash (ADR-0061)", async () => {
  const dest = freshRepo();
  assert.equal(fs.existsSync(path.join(dest, ".gitagent/foreman/ORG.export.local")), false);
  const entry = runBridgeSync(appendLedgerEntry(dest, { kind: "receipt", msn_id: "MSN-0100", payload: { verify_status: "passed" }, sign: false }), bridgePlatform());
  assert.equal("org_id" in entry, false);
  assert.equal("repository_hash" in entry, false);
  assert.equal((await run(verifyLedgerChain(dest))).ok, true);
});

test("ledger-append: failure under ledger.mode=local warns and verify still reports", async () => {
  const dest = freshRepo();
  appendLedgerFixture(dest, { msn_id: "MSN-0100" });
  const tip = await run(readLedgerTip(dest));
  assert.ok(tip);
  const corrupt = commitBlobAsEntry(dest, tip, "not-json\n");
  assert.equal(await run(casUpdateLedgerRef(dest, corrupt, tip)), true);
  const result = runBridgeSync(appendLedgerIfEnabled(dest, "receipt", "MSN-0101", { verify_status: "passed" }), bridgePlatform());
  assert.equal(result.kind, "failed");
  assert.match(ledgerFailureLine(result) ?? "", /GXT_LEDGER_CHAIN_BROKEN/);
  const report = await run(verifyLedgerChain(dest));
  assert.equal(report.ok, false);
  assert.ok(report.errors.length > 0);
});

test("ledger-append: stdin/mktree commit is byte-identical entry.json and prev chain", async () => {
  const dest = freshRepo();
  const first = appendLedgerFixture(dest, {
    msn_id: "MSN-0100",
    payload: { verify_status: "passed" },
  });
  const tip = await run(readLedgerTip(dest));
  assert.ok(tip);
  const shown = gitRun(dest, ["show", `${tip}:entry.json`]);
  assert.equal(shown.ok, true);
  assert.equal(shown.stdout, `${JSON.stringify(first, null, 2)}\n`);
  assert.equal(first.prev_entry_hash, genesisPrevHash());
  const second = appendLedgerFixture(dest, { msn_id: "MSN-0101" });
  assert.equal(second.prev_entry_hash, entryHash(first));
});

function appendInChild(root: string, msnId: string): Promise<{ status: number | null; stderr: string }> {
  const dist = (rel: string) => JSON.stringify(pathToFileURL(path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..", rel)).href);
  const script = `
    import { appendLedgerEntry } from ${dist("packages/missions/src/ledger/ledger-append.js")};
    import { runBridgeSync } from ${dist("packages/core/src/run-bridge.js")};
    import { bridgePlatform } from ${dist("packages/git/src/bridge-platform.js")};
    runBridgeSync(appendLedgerEntry(${JSON.stringify(root)}, {
      kind: "receipt",
      msn_id: ${JSON.stringify(msnId)},
      payload: { verify_status: "passed" },
      sign: false,
    }), bridgePlatform());
  `;
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
      env: process.env,
    });
    let stderr = "";
    child.stderr.on("data", (chunk: Buffer | string) => {
      stderr += chunk.toString();
    });
    child.on("close", (status) => resolve({ status, stderr }));
  });
}

test("ledger-append: two concurrent appenders never fork the ref", async () => {
  const dest = freshRepo();
  const [a, b] = await Promise.all([appendInChild(dest, "MSN-0201"), appendInChild(dest, "MSN-0202")]);
  assert.equal(a.status, 0, a.stderr);
  assert.equal(b.status, 0, b.stderr);
  const report = await run(verifyLedgerChain(dest));
  assert.equal(report.ok, true);
  assert.equal(report.count, 2);
  const parents = gitRun(dest, ["rev-list", "--parents", LEDGER_REF]);
  for (const line of parents.stdout.trim().split("\n").filter(Boolean)) {
    assert.ok(line.split(" ").length <= 2, `forked commit: ${line}`);
  }
});
