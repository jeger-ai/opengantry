/**
 * MSN-0381 (issue #356, ADR-0063 Q10): the draft-token HMAC key lives in the per-user state dir, outside the repository.
 * The old attack read `.gitagent/foreman/DRAFT_TOKEN.key` and signed its own draft; that key is now refused.
 */
import { EFFECT_IMPORTS } from "./test-shared.js";
import { runTest } from "#core/testing/run-test.js";
import test, { mock } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execSync, spawn, spawnSync } from "node:child_process";
import { Effect, Fiber, Layer } from "effect";
import { TestClock } from "effect/testing";
import { PlatformLive } from "#git/platform.js";
import { createDraftTokenEffect, verifyDraftTokenEffect, DraftTokenRefused } from "#missions/draft-token.js";
import { canonicalJson } from "#core/canonical-json.js";
import { emptyDraftTokenInterrogationFields } from "./test-fixtures.js";

function repo(prefix: string): string {
  const dest = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  fs.writeFileSync(path.join(dest, "README.md"), "fixture\n");
  execSync("git init -q && git config user.email t@example.com && git config user.name T && git add . && git commit -qm init", { cwd: dest, stdio: "pipe" });
  return dest;
}

async function draft(dest: string): Promise<string> {
  return (await runTest(createDraftTokenEffect(dest, { title: "Add hover state", msn_id: "MSN-0101", skill_key: "gantry", gate_command: "npm test", ...emptyDraftTokenInterrogationFields() }), PlatformLive)).draft_token;
}

/** What an agent that can read a key does: re-sign a payload of its choice with that key. */
function forge(token: string, key: Buffer, change: Record<string, unknown>): string {
  const payload = { ...(JSON.parse(Buffer.from(token.split(".")[0]!, "base64url").toString("utf8")) as Record<string, unknown>), ...change };
  const sig = crypto.createHmac("sha256", key).update(canonicalJson(payload), "utf8").digest("base64url");
  return `${Buffer.from(canonicalJson(payload), "utf8").toString("base64url")}.${sig}`;
}

// test-tmpdir-setup points GANTRY_STATE_DIR at the run's temporary directory. CI's plain `node --test` run has no
// preload, so set one here too: these tests must never touch the real ~/.opengantry.
process.env.GANTRY_STATE_DIR ||= fs.mkdtempSync(path.join(os.tmpdir(), "og-auth-state-"));
const stateDir = (): string => process.env.GANTRY_STATE_DIR!;
const code = (c: string) => (e: unknown) => e instanceof DraftTokenRefused && e.code === c;

test("draft token: the key is written to the per-user state dir, never into the repository", async () => {
  const dest = repo("og-auth-key-");
  await draft(dest);
  assert.equal(fs.existsSync(path.join(dest, ".gitagent", "foreman", "DRAFT_TOKEN.key")), false);
  const rel = path.relative(fs.realpathSync(dest), fs.realpathSync(stateDir()));
  assert.ok(rel.startsWith("..") || path.isAbsolute(rel), "state dir is outside the repository");
  const state = JSON.parse(fs.readFileSync(path.join(stateDir(), "draft-token.json"), "utf8")) as { key: string };
  assert.ok(Buffer.from(state.key, "base64url").length >= 32);
  if (process.platform !== "win32") assert.equal(fs.statSync(path.join(stateDir(), "draft-token.json")).mode & 0o077, 0, "owner-only file");
});

test("draft token: a draft approved in one repository is refused in another; the key is per user (MSN-0499)", async () => {
  const [here, there] = [repo("og-auth-here-"), repo("og-auth-there-")];
  const token = await draft(here);
  await assert.rejects(async () => runTest(verifyDraftTokenEffect(there, token, { consume: true }), PlatformLive), code("TOKEN_REPO_MISMATCH"));
  assert.equal((await runTest(verifyDraftTokenEffect(here, token, { consume: true }), PlatformLive)).msn_id, "MSN-0101", "the refusal elsewhere did not use the draft up");
});

test("draft token: a draft signed with an agent-readable in-repo key is refused (the old attack)", async () => {
  const dest = repo("og-auth-legacy-");
  const legit = await draft(dest);
  const legacyKey = crypto.randomBytes(32);
  fs.mkdirSync(path.join(dest, ".gitagent", "foreman"), { recursive: true });
  fs.writeFileSync(path.join(dest, ".gitagent", "foreman", "DRAFT_TOKEN.key"), legacyKey);
  const forged = forge(legit, legacyKey, { draft_id: crypto.randomUUID(), title: "self-approved" });
  await assert.rejects(async () => runTest(verifyDraftTokenEffect(dest, forged, { consume: true }), PlatformLive), code("TOKEN_LEGACY_KEY"));
  await assert.rejects(async () => runTest(verifyDraftTokenEffect(dest, legit, { consume: false }), PlatformLive), code("TOKEN_LEGACY_KEY"), "nothing verifies while the legacy key is present");
  await assert.rejects(async () => draft(dest), code("TOKEN_LEGACY_KEY"), "the operator is told before anything is signed");
  fs.rmSync(path.join(dest, ".gitagent", "foreman", "DRAFT_TOKEN.key"));
  await assert.rejects(async () => runTest(verifyDraftTokenEffect(dest, forged, { consume: true }), PlatformLive), code("TOKEN_SIGNATURE_INVALID"), "the old key never signs again");
  assert.equal((await runTest(verifyDraftTokenEffect(dest, legit, { consume: false }), PlatformLive)).msn_id, "MSN-0101");
});

test("draft token: the replay ledger cannot be reset from the repository; deleting or corrupting the state refuses", async () => {
  const dest = repo("og-auth-replay-");
  const token = await draft(dest);
  await runTest(verifyDraftTokenEffect(dest, token, { consume: true }), PlatformLive);
  fs.rmSync(path.join(dest, ".gitagent", "history"), { recursive: true, force: true });
  await assert.rejects(async () => runTest(verifyDraftTokenEffect(dest, token, { consume: true }), PlatformLive), code("TOKEN_REPLAYED"), "the old in-repo ledger path holds nothing");

  const stateFile = path.join(stateDir(), "draft-token.json");
  const kept = fs.readFileSync(stateFile, "utf8");
  for (const bad of ["{not json", "null", "[]", JSON.stringify({ ...(JSON.parse(kept) as object), used: "none" })]) {
    fs.writeFileSync(stateFile, bad);
    await assert.rejects(async () => runTest(verifyDraftTokenEffect(dest, token, { consume: true }), PlatformLive), code("TOKEN_STATE_INVALID"), `a corrupt ledger never reads as empty: ${bad.slice(0, 20)}`);
  }
  await assert.rejects(async () => draft(dest), code("TOKEN_STATE_INVALID"));

  fs.rmSync(stateFile);
  await assert.rejects(async () => runTest(verifyDraftTokenEffect(dest, token, { consume: true }), PlatformLive), code("TOKEN_KEY_MISSING"), "deleting the ledger deletes the key");
  await draft(dest);
  await assert.rejects(async () => runTest(verifyDraftTokenEffect(dest, token, { consume: true }), PlatformLive), code("TOKEN_SIGNATURE_INVALID"), "a fresh key never accepts an old draft");
});

test("draft token: a state dir inside the repository or a relative one is refused", async () => {
  const dest = repo("og-auth-statedir-");
  const prev = process.env.GANTRY_STATE_DIR;
  try {
    process.env.GANTRY_STATE_DIR = path.join(dest, ".gitagent", "history", "state");
    await assert.rejects(async () => draft(dest), code("TOKEN_STATE_INVALID"));
    process.env.GANTRY_STATE_DIR = "relative/state";
    await assert.rejects(async () => draft(dest), code("TOKEN_STATE_INVALID"));
  } finally {
    if (prev === undefined) delete process.env.GANTRY_STATE_DIR;
    else process.env.GANTRY_STATE_DIR = prev;
  }
});

async function withStateDir<T>(dir: string, fn: () => Promise<T>): Promise<T> {
  const prev = process.env.GANTRY_STATE_DIR;
  process.env.GANTRY_STATE_DIR = dir;
  try {
    return await fn();
  } finally {
    if (prev === undefined) delete process.env.GANTRY_STATE_DIR;
    else process.env.GANTRY_STATE_DIR = prev;
  }
}

test("draft token: a state dir reached through a link into the repository, or named ..x inside it, is refused", async () => {
  const dest = repo("og-auth-statelink-");
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "og-auth-statelink-out-"));
  fs.symlinkSync(dest, path.join(outside, "link"));
  await withStateDir(path.join(outside, "link", "state"), async () => assert.rejects(async () => draft(dest), code("TOKEN_STATE_INVALID"), "the missing state dir resolves through the link"));
  assert.equal(fs.existsSync(path.join(dest, "state")), false, "no key written into the repository");
  await withStateDir(path.join(dest, "..cache"), async () => assert.rejects(async () => draft(dest), code("TOKEN_STATE_INVALID"), "..cache is a child of the repository"));
  assert.equal(fs.existsSync(path.join(dest, "..cache")), false);
  const sibling = fs.mkdtempSync(path.join(os.tmpdir(), "og-auth-statelink-ok-"));
  await withStateDir(path.join(sibling, "nested", "state"), async () => assert.ok(await draft(dest), "a missing dir outside the repository is fine"));
});

const stateFileIn = (dir: string): string => path.join(dir, "draft-token.json");
const owner = (token: string): string => `${JSON.stringify({ token, pid: 1 })}\n`;

test("draft token lock: an old lock is never taken over; it refuses with TOKEN_STATE_LOCKED naming the path (review round 2)", async () => {
  const dest = repo("og-auth-lock-stale-");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "og-auth-lock-stale-state-"));
  await withStateDir(dir, async () => {
    const token = await draft(dest);
    const before = fs.readFileSync(stateFileIn(dir), "utf8");
    const lock = `${stateFileIn(dir)}.lock`;
    fs.writeFileSync(lock, owner("crashed"));
    const old = new Date(Date.now() - 24 * 3600_000);
    fs.utimesSync(lock, old, old);
    await assert.rejects(async () => runTest(verifyDraftTokenEffect(dest, token, { consume: true }), PlatformLive), (e: unknown) => {
      const m = (e as Error).message;
      return code("TOKEN_STATE_LOCKED")(e) && m.includes(lock) && /delete it only if no gantry process is running/.test(m);
    });
    assert.equal(fs.readFileSync(lock, "utf8"), owner("crashed"), "the lock is left for the operator");
    assert.equal(fs.readFileSync(stateFileIn(dir), "utf8"), before, "nothing consumed");
    fs.rmSync(lock); // what the operator does once no gantry process runs
    assert.equal((await runTest(verifyDraftTokenEffect(dest, token, { consume: true }), PlatformLive)).msn_id, "MSN-0101");
    assert.deepEqual(fs.readdirSync(dir).sort(), ["draft-token.json"], "no lock or temporary file left");
  });
});

/** node arguments of a process that consumes `token` and prints "ok" or the refusal's code. */
function consumer(dest: string, token: string): string[] {
  const script = `${EFFECT_IMPORTS}
import { verifyDraftTokenEffect } from ${JSON.stringify(new URL("../../packages/missions/src/draft-token.js", import.meta.url).href)};
try { await runTest(verifyDraftTokenEffect(process.argv[1], process.argv[2], { consume: true }), PlatformLive); console.log("ok"); } catch (e) { console.log(e.code ?? String(e)); }`;
  return ["--input-type=module", "-e", script, dest, token];
}

/** Run `during` once, inside the next call's critical section (right when it reads the state file). */
function insideCriticalSection(dir: string, during: () => void): { restore: () => void } {
  const real = fs.readFileSync.bind(fs) as (...a: unknown[]) => unknown;
  let fired = false;
  const spy = mock.method(fs, "readFileSync", (...args: unknown[]) => {
    if (!fired && args[0] === stateFileIn(dir)) {
      fired = true;
      during();
    }
    return real(...args);
  });
  return { restore: () => spy.mock.restore() };
}

test("draft token lock: a second consumer while the first holds the lock refuses; the token is consumed once", async () => {
  const dest = repo("og-auth-lock-interleave-");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "og-auth-lock-interleave-state-"));
  await withStateDir(dir, async () => {
    const token = await draft(dest);
    let second = "";
    // Another process, run to its end while this one is inside the lock.
    const hook = insideCriticalSection(dir, () => {
      const r = spawnSync(process.execPath, consumer(dest, token), { encoding: "utf8" });
      second = r.stdout.trim() || r.stderr;
    });
    try {
      assert.equal((await runTest(verifyDraftTokenEffect(dest, token, { consume: true }), PlatformLive)).msn_id, "MSN-0101", "the holder succeeds");
    } finally {
      hook.restore();
    }
    assert.equal(second, "TOKEN_STATE_LOCKED", "the consumer that came in while the lock was held refused");
    await assert.rejects(async () => runTest(verifyDraftTokenEffect(dest, token, { consume: true }), PlatformLive), code("TOKEN_REPLAYED"));
  });
});

test("draft token lock: a lock replaced while held refuses the write, is left in place, and the original error survives a failed release", async () => {
  const dest = repo("og-auth-lock-paused-");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "og-auth-lock-paused-state-"));
  await withStateDir(dir, async () => {
    const token = await draft(dest);
    const lock = `${stateFileIn(dir)}.lock`;
    const before = fs.readFileSync(stateFileIn(dir), "utf8");
    const stderr = mock.method(process.stderr, "write", () => true);
    // Someone removed the lock by hand and another process took a new one.
    const hook = insideCriticalSection(dir, () => fs.writeFileSync(lock, owner("the-new-owner")));
    try {
      await assert.rejects(async () => runTest(verifyDraftTokenEffect(dest, token, { consume: true }), PlatformLive), (e: unknown) => code("TOKEN_STATE_INVALID")(e) && /ownership/.test((e as Error).message) && (e as { lockReleaseError?: unknown }).lockReleaseError instanceof Error);
      // fn's own error (a bad signature) is the one thrown, not the release failure.
      fs.rmSync(lock);
      const hook2 = insideCriticalSection(dir, () => fs.writeFileSync(lock, owner("another")));
      try {
        await assert.rejects(async () => runTest(verifyDraftTokenEffect(dest, `${token.split(".")[0]!}.AAAA`, { consume: true }), PlatformLive), code("TOKEN_SIGNATURE_INVALID"));
      } finally {
        hook2.restore();
      }
      assert.ok(stderr.mock.calls.some((c) => /lock release failed/.test(String(c.arguments[0]))), "the release failure is reported");
    } finally {
      hook.restore();
      stderr.mock.restore();
    }
    assert.equal(fs.readFileSync(stateFileIn(dir), "utf8"), before, "the refused writer wrote nothing");
    assert.equal(fs.readFileSync(lock, "utf8"), owner("another"), "a lock this call does not own is never removed");
    fs.rmSync(lock);
    assert.equal((await runTest(verifyDraftTokenEffect(dest, token, { consume: true }), PlatformLive)).msn_id, "MSN-0101", "the token was not consumed by the refused writer");
  });
});

test("draft token: the new state is fsynced before it is renamed into place", async () => {
  const dest = repo("og-auth-fsync-");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "og-auth-fsync-state-"));
  await withStateDir(dir, async () => {
    const token = await draft(dest);
    const order: string[] = [];
    const realFsync = fs.fsyncSync.bind(fs);
    const realRename = fs.renameSync.bind(fs);
    const f = mock.method(fs, "fsyncSync", (fd: number) => (order.push("fsync"), realFsync(fd)));
    const r = mock.method(fs, "renameSync", (a: fs.PathLike, b: fs.PathLike) => (order.push("rename"), realRename(a, b)));
    try {
      await runTest(verifyDraftTokenEffect(dest, token, { consume: true }), PlatformLive);
    } finally {
      f.mock.restore();
      r.mock.restore();
    }
    assert.deepEqual(order, ["fsync", "rename"]);
  });
});

test("draft token lock: concurrent processes consuming one token produce exactly one success", async () => {
  const dest = repo("og-auth-lock-procs-");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "og-auth-lock-procs-state-"));
  const token = await withStateDir(dir, async () => draft(dest));
  const run = (): Promise<string> =>
    new Promise((resolve) => {
      const child = spawn(process.execPath, consumer(dest, token), { env: { ...process.env, GANTRY_STATE_DIR: dir }, stdio: ["ignore", "pipe", "inherit"] });
      let out = "";
      child.stdout.on("data", (d: Buffer) => (out += d.toString()));
      child.on("close", () => resolve(out.trim()));
    });
  const outcomes = await Promise.all(Array.from({ length: 8 }, run));
  assert.equal(outcomes.filter((o) => o === "ok").length, 1, outcomes.join(","));
  assert.ok(outcomes.every((o) => ["ok", "TOKEN_REPLAYED", "TOKEN_STATE_LOCKED"].includes(o)), outcomes.join(","));
  assert.deepEqual(fs.readdirSync(dir).sort(), ["draft-token.json"]);
});

test("draft token lock: an error other than an existing lock is reported, not taken for a lock", { skip: process.platform === "win32" || process.getuid?.() === 0 }, async () => {
  const dest = repo("og-auth-lock-eacces-");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "og-auth-lock-eacces-state-"));
  await withStateDir(dir, async () => {
    await draft(dest);
    fs.chmodSync(dir, 0o500);
    try {
      const started = Date.now();
      await assert.rejects(async () => draft(dest), (e: unknown) => (e as NodeJS.ErrnoException).code === "EACCES");
      assert.ok(Date.now() - started < 1500, "no wait for a lock that does not exist");
    } finally {
      fs.chmodSync(dir, 0o700);
    }
  });
});

test("draft token lock: a live lock held by another owner refuses with TOKEN_STATE_LOCKED after the bounded wait", async () => {
  const dest = repo("og-auth-lock-live-");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "og-auth-lock-live-state-"));
  await withStateDir(dir, async () => {
    await draft(dest);
    const lock = `${stateFileIn(dir)}.lock`;
    fs.writeFileSync(lock, owner("alive"));
    await assert.rejects(async () => draft(dest), code("TOKEN_STATE_LOCKED"));
    assert.equal(fs.readFileSync(lock, "utf8"), owner("alive"), "a live lock is never removed");
  });
});

// MSN-0484 (#400 S5.8): the token's life and the lock wait run on effect's Clock, so TestClock drives them.
const onTestClock = <A, E>(effect: Effect.Effect<A, E, Layer.Success<typeof PlatformLive>>): Promise<A> =>
  Effect.runPromise(effect.pipe(Effect.provide(Layer.merge(PlatformLive, TestClock.layer()))));

test("draft token: under TestClock a token verifies to its last second and is refused one second later", async () => {
  const dest = repo("og-auth-clock-");
  const life = Effect.gen(function* () {
    yield* TestClock.setTime(Date.UTC(2026, 11, 22, 9, 0, 0, 900));
    const created = yield* createDraftTokenEffect(dest, { title: "t", msn_id: "MSN-0101", skill_key: "gantry", gate_command: "npm test", ...emptyDraftTokenInterrogationFields(), ttlSeconds: 120 });
    yield* TestClock.setTime(created.payload.exp * 1000 + 999);
    const last = yield* verifyDraftTokenEffect(dest, created.draft_token, { consume: false });
    yield* TestClock.setTime((created.payload.exp + 1) * 1000);
    const expired = yield* Effect.flip(verifyDraftTokenEffect(dest, created.draft_token, { consume: true }));
    return { created, last, expired };
  });
  const { created, last, expired } = await onTestClock(life);
  assert.deepEqual([created.payload.iat, created.expires_at], [Date.UTC(2026, 11, 22, 9) / 1000, "2026-12-22T09:02:00.000Z"]);
  assert.equal(last.msn_id, "MSN-0101");
  assert.equal(expired.code, "TOKEN_EXPIRED");
});

test("draft token: a held lock is waited for on the Clock and refused after 2 s; an interrupted wait leaves the holder's lock alone", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "og-auth-lock-clock-state-"));
  const previous = process.env.GANTRY_STATE_DIR;
  process.env.GANTRY_STATE_DIR = dir;
  try {
    const dest = repo("og-auth-lock-clock-");
    const token = await draft(dest);
    const lock = `${stateFileIn(dir)}.lock`;
    fs.writeFileSync(lock, "someone else\n");
    const waits = Effect.gen(function* () {
      const refused = yield* Effect.forkChild(Effect.flip(verifyDraftTokenEffect(dest, token, { consume: true })));
      yield* TestClock.adjust("1900 millis");
      const early = refused.pollUnsafe();
      yield* TestClock.adjust("200 millis");
      const late = yield* Fiber.join(refused);
      const interrupted = yield* Effect.forkChild(verifyDraftTokenEffect(dest, token, { consume: true }));
      yield* TestClock.adjust("100 millis");
      yield* Fiber.interrupt(interrupted);
      return { early, late };
    });
    const { early, late } = await onTestClock(waits);
    assert.equal(early, undefined, "still waiting before the limit");
    assert.equal(late.code, "TOKEN_STATE_LOCKED");
    assert.equal(fs.readFileSync(lock, "utf8"), "someone else\n");
    fs.rmSync(lock);
    assert.equal((await runTest(verifyDraftTokenEffect(dest, token, { consume: true }), PlatformLive)).msn_id, "MSN-0101", "nothing was consumed while the lock was held");
  } finally {
    if (previous === undefined) delete process.env.GANTRY_STATE_DIR;
    else process.env.GANTRY_STATE_DIR = previous;
  }
});
