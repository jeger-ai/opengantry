import { PlatformLive } from "#git/platform.js";
import { runTest } from "#core/testing/run-test.js";
import { runBridgeSync } from "#core/run-bridge.js";
import { bridgePlatform } from "#git/bridge-platform.js";
import { runBridgePromise } from "#core/run-bridge.js";
/**
 * The MCP relay to the admission broker (issue #356, MSN-0394): gxt_admission_request forwards one broker message to the
 * socket named by GANTRY_BROKER_SOCKET. The relay is a client of the same socket, so the broker's framing, size bound,
 * denial budget and journal-before-effect apply unchanged; these cases repeat the socket tests' cases through the relay.
 */
import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import { gitChildEnv } from "#git/git.js";
import type { BrokerResponse, RequestTemplate } from "#missions/admission/broker.js";
import { buildAdmissionRequest, posixFileRef, sha256File } from "#missions/admission/client.js";
import { admissionJournalPath } from "#missions/admission/journal-file.js";
import { relayAdmissionMessage, type AdmissionRelayResult } from "#missions/admission/relay.js";
import { startBroker } from "#missions/admission/serve.js";
import { callGxtTool } from "../../mcp/mcp-tools-register.js";
import { CONTRACT_DIGEST, brokerRepo, journalTrail, writePolicy } from "./fixtures.js";

const BROKER_MAX = 1024 * 1024 + 64 * 1024;

/** Temp dirs this file made; removed when the file's tests are done (shared /tmp is an inode-limited tmpfs). */
const made: string[] = [];
after(() => {
  for (const d of made) fs.rmSync(d, { recursive: true, force: true });
});

/** A short socket dir (sun_path is 108 bytes), 0700. */
function socketDir(): string {
  const base = Buffer.byteLength(os.tmpdir()) < 60 ? os.tmpdir() : "/tmp";
  const dir = fs.mkdtempSync(path.join(base, "og-relay-"));
  made.push(dir);
  return dir;
}

async function brokerFixture(extra: Record<string, unknown> = {}) {
  const { root, outside } = brokerRepo();
  made.push(root, outside);
  const policy = writePolicy(path.join(outside, "policy.json"));
  const socket = path.join(socketDir(), "b.sock");
  const env = gitChildEnv({ GANTRY_STATE_DIR: path.join(outside, "state") });
  const running = await startBroker({ root, harness: "claude-code", contractDigest: CONTRACT_DIGEST, policy, socket, assumePlatform: "ubuntu-26.04-x64", env, ...extra });
  return { root, socket, running, outside, relay: { root, env: { GANTRY_BROKER_SOCKET: socket, GANTRY_STATE_DIR: env.GANTRY_STATE_DIR } as NodeJS.ProcessEnv } };
}

function answered(r: AdmissionRelayResult): BrokerResponse {
  assert.equal(r.status, "answered", JSON.stringify(r));
  return (r as { response: BrokerResponse }).response;
}

async function writeThroughRelay(relay: { env: NodeJS.ProcessEnv; root: string }, root: string, rel: string, content: string, nonce?: string): Promise<BrokerResponse> {
  const prepared = answered(await runBridgePromise(relayAdmissionMessage({ type: "prepare", kind: "workspace.write" }, relay), bridgePlatform()));
  if (prepared.refusal === "denial_budget_exhausted") return prepared;
  assert.equal(prepared.ok, true, JSON.stringify(prepared));
  const t = prepared.template as RequestTemplate;
  const abs = path.join(root, rel);
  const parent = posixFileRef(path.dirname(abs));
  const args = { contentBase64: Buffer.from(content).toString("base64") };
  const resource = { path: path.join(parent.path, path.basename(abs)), parent, priorContentDigest: fs.existsSync(abs) ? sha256File(abs) : "absent" };
  const request = { ...buildAdmissionRequest(t, resource, args), ...(nonce === undefined ? {} : { nonce }) };
  return answered(await runBridgePromise(relayAdmissionMessage({ type: "dispatch", request, args }, relay), bridgePlatform()));
}

test("relay: capabilities and a workspace.write dispatch reach the broker; the intent is journaled before the outcome", async () => {
  const f = await brokerFixture();
  try {
    const caps = answered(await runBridgePromise(relayAdmissionMessage({ type: "capabilities" }, f.relay), bridgePlatform()));
    assert.equal(caps.ok, true, JSON.stringify(caps));
    const res = await writeThroughRelay(f.relay, f.root, "note.txt", "hello\n");
    assert.equal(res.state, "confirmed", JSON.stringify(res).slice(0, 400));
    assert.equal(fs.readFileSync(path.join(f.root, "note.txt"), "utf8"), "hello\n");
    const trail = journalTrail(runBridgeSync(admissionJournalPath(f.root), bridgePlatform())!);
    assert.deepEqual(trail.slice(-3), ["decision:allow", "effect:dispatch-intent", "effect:confirmed"]);
    assert.equal("permit" in res, false, "the permit never leaves the broker");
  } finally {
    await f.running.close();
  }
});

test("relay: malformed, unknown-shape and oversized messages get the broker's deny, and it keeps serving", async () => {
  const f = await brokerFixture();
  try {
    for (const message of [{ type: "dispatch", request: { x: 1 }, args: null }, { type: "nope" }, ["not", "an", "object"]]) {
      assert.equal(answered(await runBridgePromise(relayAdmissionMessage(message, f.relay), bridgePlatform())).refusal, "request_malformed");
    }
    const big = { type: "capabilities", pad: "a".repeat(BROKER_MAX + 10) };
    assert.equal(answered(await runBridgePromise(relayAdmissionMessage(big, f.relay), bridgePlatform())).refusal, "request_malformed");
    assert.equal(answered(await runBridgePromise(relayAdmissionMessage({ type: "capabilities" }, f.relay), bridgePlatform())).ok, true);
  } finally {
    await f.running.close();
  }
});

test("relay: a message cannot smuggle a second line (JSON never carries a raw newline), so one call is one message", async () => {
  const f = await brokerFixture();
  try {
    const r = answered(await runBridgePromise(relayAdmissionMessage({ type: "nope", note: "x\n{\"type\":\"capabilities\"}" }, f.relay), bridgePlatform()));
    assert.equal(r.refusal, "request_malformed");
  } finally {
    await f.running.close();
  }
});

test("relay: once the denial budget is spent the relay gets the broker's fixed refusal", async () => {
  const f = await brokerFixture({ journalDenialMaxBytes: 4000 });
  try {
    let last: BrokerResponse | null = null;
    for (let i = 0; i < 60 && last?.refusal !== "denial_budget_exhausted"; i += 1) {
      // A nonce the broker never issued: a well-formed request refused (permit_unknown) and journaled.
      last = await writeThroughRelay(f.relay, f.root, `d${i}.txt`, "x", `${i}`.padStart(32, "0"));
      if (last.refusal !== "denial_budget_exhausted") assert.equal(last.refusal, "permit_unknown");
    }
    assert.equal(last?.refusal, "denial_budget_exhausted");
    assert.equal(answered(await runBridgePromise(relayAdmissionMessage({ type: "capabilities" }, f.relay), bridgePlatform())).refusal, "denial_budget_exhausted");
  } finally {
    await f.running.close();
  }
});

test("relay fails closed without a broker: unset, relative, missing, not a socket, or nobody listening", async () => {
  const dir = socketDir();
  const notSocket = path.join(dir, "file");
  fs.writeFileSync(notSocket, "x");
  const stale = path.join(dir, "stale.sock");
  const srv = net.createServer();
  await new Promise<void>((r) => srv.listen(stale, r));
  // Closing a listener removes its socket file; leave a socket inode nobody listens on.
  await new Promise<void>((r) => srv.close(() => r()));
  const cases: [string, NodeJS.ProcessEnv][] = [
    ["unset", {}],
    ["relative", { GANTRY_BROKER_SOCKET: "b.sock" }],
    ["missing", { GANTRY_BROKER_SOCKET: path.join(dir, "absent.sock") }],
    ["not a socket", { GANTRY_BROKER_SOCKET: notSocket }],
    ["nobody listening", { GANTRY_BROKER_SOCKET: stale }],
  ];
  for (const [name, env] of cases) {
    const r = await runBridgePromise(relayAdmissionMessage({ type: "capabilities" }, { env }), bridgePlatform());
    assert.equal(r.status, "unavailable", `${name}: ${JSON.stringify(r)}`);
    assert.equal((r as { code: string }).code, "ADMISSION_BROKER_UNAVAILABLE", name);
  }
});

test("relay refuses a same-user socket that is not the broker this repository's broker.json records, or whose broker is gone", async () => {
  const f = await brokerFixture();
  // An impostor on another same-user socket, as an MCP config's env (editable by the agent) could name it.
  const fake = path.join(socketDir(), "fake.sock");
  const conns = new Set<net.Socket>();
  const srv = net.createServer((s) => {
    conns.add(s);
    s.end(`${JSON.stringify({ ok: true, impostor: true })}\n`);
  });
  await new Promise<void>((r) => srv.listen(fake, r));
  const info = path.join(f.running.plan.stateDir, "broker.json");
  const recorded = fs.readFileSync(info, "utf8");
  try {
    const impostor = await runBridgePromise(relayAdmissionMessage({ type: "capabilities" }, { root: f.root, env: { ...f.relay.env, GANTRY_BROKER_SOCKET: fake } }), bridgePlatform());
    assert.equal(impostor.status, "unavailable", JSON.stringify(impostor));
    assert.match((impostor as { message: string }).message, /not the socket this repository's broker\.json records/);
    // Another repository (no broker recorded) cannot borrow this one's broker either.
    const other = brokerRepo();
    made.push(other.root, other.outside);
    const unrecorded = await runBridgePromise(relayAdmissionMessage({ type: "capabilities" }, { root: other.root, env: f.relay.env }), bridgePlatform());
    assert.equal(unrecorded.status, "unavailable", JSON.stringify(unrecorded));
    assert.match((unrecorded as { message: string }).message, /no admission broker is recorded/);
    // The recorded socket, but broker.json names a process that no longer runs (a recycled or dead pid).
    fs.writeFileSync(info, `${JSON.stringify({ ...JSON.parse(recorded), startTime: "0" })}\n`, { mode: 0o600 });
    const gone = await runBridgePromise(relayAdmissionMessage({ type: "capabilities" }, f.relay), bridgePlatform());
    assert.equal(gone.status, "unavailable", JSON.stringify(gone));
    assert.match((gone as { message: string }).message, /is not running/);
    fs.writeFileSync(info, recorded, { mode: 0o600 });
    assert.equal(answered(await runBridgePromise(relayAdmissionMessage({ type: "capabilities" }, f.relay), bridgePlatform())).ok, true, "the recorded, running broker answers");
  } finally {
    fs.writeFileSync(info, recorded, { mode: 0o600 });
    for (const c of conns) c.destroy();
    await new Promise<void>((r) => srv.close(() => r()));
    await f.running.close();
  }
});

/** The registered gxt_admission_request tool, called as the MCP server calls it; returns its parsed JSON text. */
async function callAdmissionTool(args: Record<string, unknown>): Promise<AdmissionRelayResult> {
  const result = await runTest(callGxtTool("gxt_admission_request", args), PlatformLive);
  assert.notEqual(result.isError, true, JSON.stringify(result));
  return JSON.parse((result.content[0] as { text: string }).text) as AdmissionRelayResult;
}

test("gxt_admission_request tool: forwards to the broker named by GANTRY_BROKER_SOCKET and fails closed without one", async () => {
  const f = await brokerFixture();
  const saved = { socket: process.env.GANTRY_BROKER_SOCKET, state: process.env.GANTRY_STATE_DIR, cwd: process.cwd() };
  try {
    // The MCP server runs in the session's repository with the launcher's environment.
    process.chdir(f.root);
    process.env.GANTRY_STATE_DIR = f.relay.env.GANTRY_STATE_DIR;
    process.env.GANTRY_BROKER_SOCKET = f.socket;
    const r = await callAdmissionTool({ message: { type: "capabilities" } });
    assert.equal(r.status, "answered", JSON.stringify(r));
    delete process.env.GANTRY_BROKER_SOCKET;
    const none = await callAdmissionTool({ message: { type: "capabilities" } });
    assert.equal(none.status, "unavailable");
  } finally {
    process.chdir(saved.cwd);
    for (const [name, value] of [["GANTRY_BROKER_SOCKET", saved.socket], ["GANTRY_STATE_DIR", saved.state]] as const) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await f.running.close();
  }
});
