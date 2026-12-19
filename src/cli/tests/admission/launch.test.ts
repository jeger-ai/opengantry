/**
 * `gantry admission launch -- <harness…>` (issue #356, MSN-0394): a session broker for one harness run. The harness gets
 * GANTRY_BROKER_SOCKET, its MCP server (simulated here by a fake harness calling the relay the gxt_admission_request tool calls)
 * reaches the broker, the harness's exit status is launch's, and the broker is gone when the harness is.
 */
import test, { after } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { getRepoRoot, gitChildEnv } from "#git/git.js";
import { admissionJournalPath } from "#missions/admission/journal-file.js";
import { closeFdsExec } from "#core/close-fds.js";
import { CONTRACT_DIGEST, brokerRepo, writePolicy } from "./fixtures.js";

const OG = getRepoRoot();
const CLI = path.join(OG, "dist", "cli", "index.js");
/** What the gxt_admission_request tool calls: the fake harness plays its MCP server. */
const RELAY = path.join(OG, "dist", "packages", "missions", "src", "admission", "relay.js");
// MSN-0453: the relay is an Effect; a harness runs it through the bridge, as the MCP handler does.
const BRIDGE = path.join(OG, "dist", "packages", "core", "src", "run-bridge.js");
const PLATFORM = path.join(OG, "dist", "packages", "git", "src", "bridge-platform.js");
const RELAY_IMPORTS = `import { relayAdmissionMessage } from ${JSON.stringify(RELAY)};
import { runBridgePromise } from ${JSON.stringify(BRIDGE)};
import { bridgePlatform } from ${JSON.stringify(PLATFORM)};`;

/** Temp dirs this file made; removed when the file's tests are done (shared /tmp is an inode-limited tmpfs). */
const made: string[] = [];
after(() => {
  for (const d of made) fs.rmSync(d, { recursive: true, force: true });
});

function socketDir(): string {
  const base = Buffer.byteLength(os.tmpdir()) < 60 ? os.tmpdir() : "/tmp";
  const dir = fs.mkdtempSync(path.join(base, "og-launch-"));
  made.push(dir);
  return dir;
}

/** A fake harness: asks the broker for its capabilities through the MCP relay, prints the result, exits with argv[2]. */
function fakeHarness(dir: string): string {
  const file = path.join(dir, "harness.mjs");
  fs.writeFileSync(
    file,
    `${RELAY_IMPORTS}
const r = await runBridgePromise(relayAdmissionMessage({ type: "capabilities" }), bridgePlatform());
console.log(JSON.stringify({ socket: process.env.GANTRY_BROKER_SOCKET ?? null, status: r.status, ok: r.response?.ok ?? null }));
if (process.argv[2] === "wait") { process.on("SIGTERM", () => process.exit(42)); setInterval(() => {}, 1000); console.log("waiting"); }
else if (process.argv[2] === "sigint") {
  // Claude Code exits on a second Ctrl-C: count every SIGINT, then exit 10 + the count once they have settled.
  let n = 0;
  process.on("SIGINT", () => { n += 1; console.log("harness SIGINT " + n); if (n === 1) setTimeout(() => process.exit(10 + n), 700); });
  setInterval(() => {}, 1000);
  console.log("waiting");
}
else if (process.argv[2] === "usr2") process.kill(process.pid, "SIGUSR2");
else process.exit(Number(process.argv[2] ?? 0));
`,
  );
  return file;
}

function fixture() {
  const { root, outside } = brokerRepo();
  made.push(root, outside);
  const policy = writePolicy(path.join(outside, "policy.json"));
  const stateDir = path.join(outside, "state");
  const socket = path.join(socketDir(), "b.sock");
  return { root, outside, policy, socket, stateDir, env: gitChildEnv({ GANTRY_STATE_DIR: stateDir }) };
}

function launchArgs(f: ReturnType<typeof fixture>, cmd: string[], extra: string[] = []): string[] {
  return [CLI, "admission", "launch", "--harness", "claude-code", "--contract-digest", CONTRACT_DIGEST, "--policy", f.policy, "--socket", f.socket, "--assume-platform", "ubuntu-26.04-x64", ...extra, "--", ...cmd];
}

type Launched = ReturnType<typeof spawn>;

function run(
  f: ReturnType<typeof fixture>,
  cmd: string[],
  onStdout?: (text: string, child: Launched) => void,
  opts: { detached?: boolean; onSpawn?: (child: Launched) => void; extra?: string[] } = {},
): Promise<{ code: number | null; signal: NodeJS.Signals | null; out: string; err: string }> {
  return new Promise((resolve) => {
    // detached: the launcher leads its own process group, as a terminal's foreground job does.
    const child = spawn(process.execPath, launchArgs(f, cmd, opts.extra), { cwd: f.root, env: f.env, stdio: ["ignore", "pipe", "pipe"], detached: opts.detached ?? false });
    opts.onSpawn?.(child);
    let out = "";
    let err = "";
    child.stdout!.on("data", (b: Buffer) => {
      out += b.toString();
      onStdout?.(out, child);
    });
    child.stderr!.on("data", (b: Buffer) => (err += b.toString()));
    child.on("close", (code, signal) => resolve({ code, signal, out, err }));
  });
}

function stateLeft(f: ReturnType<typeof fixture>): string[] {
  const admission = path.join(f.stateDir, "admission");
  if (!fs.existsSync(admission)) return [];
  // Each broker's state is a directory under admission/; the host config and App key sit beside them as files.
  const dirs = fs.readdirSync(admission).filter((key) => fs.statSync(path.join(admission, key)).isDirectory());
  return dirs.flatMap((key) => fs.readdirSync(path.join(admission, key)).filter((n) => n === "broker.lock" || n === "broker.json"));
}

test("launch: the harness reaches the broker through GANTRY_BROKER_SOCKET, its exit code is launch's, and the broker stops with it", async () => {
  const f = fixture();
  const harness = fakeHarness(f.outside);
  const r = await run(f, [process.execPath, harness, "7"]);
  assert.equal(r.code, 7, `${r.out}\n${r.err}`);
  const line = r.out.split("\n").find((l) => l.startsWith("{\"socket\""));
  assert.ok(line, r.out);
  assert.deepEqual(JSON.parse(line), { socket: f.socket, status: "answered", ok: true });
  assert.equal(fs.existsSync(f.socket), false, "the socket is removed");
  assert.deepEqual(stateLeft(f), [], "the instance lock and broker.json are released");
});

test("launch: SIGTERM is passed to the harness, and the broker stops after it exits", async () => {
  const f = fixture();
  const harness = fakeHarness(f.outside);
  let sent = false;
  const r = await run(f, [process.execPath, harness, "wait"], (out, child) => {
    if (!sent && out.includes("waiting")) {
      sent = true;
      child.kill("SIGTERM");
    }
  });
  assert.equal(r.code, 42, `${r.out}\n${r.err}`);
  assert.equal(fs.existsSync(f.socket), false);
  assert.deepEqual(stateLeft(f), []);
});

test("launch refuses without a harness command, and when the command cannot start (the broker is released)", async () => {
  const f = fixture();
  const none = await run(f, []);
  assert.equal(none.code, 2, none.err);
  assert.match(none.err, /GXT_ADMISSION_BROKER_CONFIG_INVALID/);
  const missing = await run(f, [path.join(f.outside, "no-such-harness")]);
  assert.notEqual(missing.code, 0);
  assert.match(missing.err, /no-such-harness/);
  assert.equal(fs.existsSync(f.socket), false);
  assert.deepEqual(stateLeft(f), []);
});

test("launch: one Ctrl-C to the process group reaches the harness once (the launcher does not pass SIGINT on), and the broker stops after it", async () => {
  const f = fixture();
  const harness = fakeHarness(f.outside);
  let sent = false;
  const r = await run(
    f,
    [process.execPath, harness, "sigint"],
    (out, child) => {
      if (!sent && out.includes("waiting")) {
        sent = true;
        // What a terminal does on Ctrl-C: one SIGINT to every process of the foreground group.
        process.kill(-child.pid!, "SIGINT");
      }
    },
    { detached: true },
  );
  assert.equal(r.out.match(/harness SIGINT \d/g)?.length, 1, `${r.out}\n${r.err}`);
  assert.equal(r.code, 11, `${r.out}\n${r.err}`);
  assert.equal(fs.existsSync(f.socket), false);
  assert.deepEqual(stateLeft(f), []);
});

test("launch: a harness killed by signal n exits 128+n (SIGUSR2 is 140 on Linux)", async () => {
  const f = fixture();
  const harness = fakeHarness(f.outside);
  const r = await run(f, [process.execPath, harness, "usr2"]);
  assert.equal(r.code, 128 + os.constants.signals.SIGUSR2, `${r.out}\n${r.err}`);
  assert.equal(r.code, 140);
  assert.deepEqual(stateLeft(f), []);
});

test("launch: a signal while the broker starts stops it before any harness runs, exits 128+n and leaves no lock", async () => {
  const f = fixture();
  const harness = fakeHarness(f.outside);
  // Hold the journal lock so that startup waits (synchronously, up to 2 s) after taking the instance lock.
  const journalLock = `${admissionJournalPath(f.root)!}.lock`;
  fs.mkdirSync(path.dirname(journalLock), { recursive: true });
  fs.writeFileSync(journalLock, "held by the test\n");
  let poll: NodeJS.Timeout | undefined;
  const r = await run(f, [process.execPath, harness, "0"], undefined, {
    onSpawn: (child) => {
      poll = setInterval(() => {
        const admission = path.join(f.stateDir, "admission");
        const locked = fs.existsSync(admission) && fs.readdirSync(admission).some((k) => fs.existsSync(path.join(admission, k, "broker.lock")));
        if (!locked) return;
        clearInterval(poll);
        child.kill("SIGTERM");
        fs.rmSync(journalLock, { force: true });
      }, 5);
    },
  });
  clearInterval(poll);
  fs.rmSync(journalLock, { force: true });
  assert.equal(r.signal, null, `the launcher was killed by ${String(r.signal)}: ${r.err}`);
  assert.equal(r.code, 128 + os.constants.signals.SIGTERM, `${r.out}\n${r.err}`);
  assert.equal(r.out.includes("\"socket\""), false, "no harness ran");
  assert.equal(fs.existsSync(f.socket), false);
  assert.deepEqual(stateLeft(f), [], "the instance lock and broker.json are released");
});

test("launch --host-config starts the broker with the host brokers, as serve does", async () => {
  const f = fixture();
  // The host config and the App key in the state dir, where the broker requires the key (admission-host-brokers.md).
  const admin = path.join(f.stateDir, "admission");
  fs.mkdirSync(admin, { recursive: true, mode: 0o700 });
  const credential = { kind: "github-app", appId: "12345", installationId: "678", privateKeyFile: "github-app.pem" };
  const config = { schema: "opengantry.admission-host.v1", github: { repository: "acme/widgets", apiBaseUrl: "https://api.github.com", gitBaseUrl: "https://github.com", protectedBranches: [], credential } };
  fs.writeFileSync(path.join(admin, "host.json"), `${JSON.stringify(config)}\n`, { mode: 0o600 });
  const pem = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs1", format: "pem" }).toString();
  fs.writeFileSync(path.join(admin, "github-app.pem"), pem, { mode: 0o600 });
  const harness = path.join(f.outside, "families.mjs");
  fs.writeFileSync(harness, `${RELAY_IMPORTS}
const r = await runBridgePromise(relayAdmissionMessage({ type: "capabilities" }), bridgePlatform());
console.log(JSON.stringify({ dispatched: r.response?.capabilities?.dispatched ?? null }));
`);
  const r = await run(f, [process.execPath, harness], undefined, { extra: ["--host-config", path.join(admin, "host.json")] });
  assert.equal(r.code, 0, `${r.out}\n${r.err}`);
  const line = r.out.split("\n").find((l) => l.startsWith("{\"dispatched\""));
  assert.ok(line, r.out);
  const { dispatched } = JSON.parse(line) as { dispatched: string[] };
  assert.ok(dispatched.includes("git.publish") && dispatched.includes("delivery.mutate"), JSON.stringify(dispatched));
  assert.deepEqual(stateLeft(f), []);
});
/** The fd planted past the gap, as in the probe (PR #379 review): Node's own close-on-exec sweep stops at the first closed fd above 15. */
const PLANTED_FD = 20;

/**
 * Run `argv` from a parent that holds fd 20 (open for append on `target`) with fds 3..19 closed: a bash that closes
 * every other fd above 2 (so fds the test runner leaked, such as 142 and 145 on CI, are gone), then execs `argv`.
 */
function fromParentWithFdPastGap(f: ReturnType<typeof fixture>, target: string, argv: string[]): Promise<{ code: number | null; out: string; err: string }> {
  const fd = fs.openSync(target, "a");
  const stdio: ("ignore" | "pipe" | number)[] = ["ignore", "pipe", "pipe"];
  while (stdio.length < PLANTED_FD) stdio.push("ignore");
  stdio.push(fd);
  return new Promise((resolve) => {
    const child = spawn("/bin/bash", ["-c", closeFdsExec([PLANTED_FD]), "og-test-parent", ...argv], { cwd: f.root, env: f.env, stdio });
    let out = "";
    let err = "";
    child.stdout!.on("data", (b: Buffer) => (out += b.toString()));
    child.stderr!.on("data", (b: Buffer) => (err += b.toString()));
    child.on("close", (code) => {
      fs.closeSync(fd);
      resolve({ code, out, err });
    });
  });
}

/** A harness stand-in that lists its own fds: `ls -l /proc/$$/fd` runs as a child of the shell, so the shell's fds are listed. */
const LIST_FDS = ["/bin/bash", "-c", "ls -l /proc/$$/fd; exit 0"];
const fdsIn = (text: string): number[] => [...text.matchAll(/ (\d+) -> /g)].map((m) => Number(m[1])).sort((a, b) => a - b);

test("launch closes every inherited fd above 2: a parent's fd 20 past the gap 3..19 does not reach the harness (MSN-0396)", { skip: process.platform !== "linux" ? "needs /proc/self/fd (Linux)" : false }, async () => {
  const f = fixture();
  const target = path.join(f.outside, "inherited-target.txt");
  fs.writeFileSync(target, "");
  // Without launch the same parent hands fd 20 to the harness: the test can fail.
  const direct = await fromParentWithFdPastGap(f, target, LIST_FDS);
  assert.deepEqual(fdsIn(direct.out), [0, 1, 2, PLANTED_FD], `the planted fd reaches a harness started directly: ${direct.out}${direct.err}`);
  // Through launch (itself Node, which inherits fd 20 past the gap): the harness sees stdio only.
  const launched = await fromParentWithFdPastGap(f, target, [process.execPath, ...launchArgs(f, LIST_FDS)]);
  assert.equal(launched.code, 0, `${launched.out}\n${launched.err}`);
  assert.deepEqual(fdsIn(launched.out), [0, 1, 2], `only stdio reaches the harness started by launch: ${launched.out}`);
  assert.equal(fs.readFileSync(target, "utf8"), "", "nothing wrote through the planted fd");
  assert.equal(fs.existsSync(f.socket), false);
  assert.deepEqual(stateLeft(f), []);
});

test("launch keeps the harness's argv and environment unchanged through the fd-closing trampoline (MSN-0396)", async () => {
  const f = fixture();
  const script = path.join(f.outside, "argv.mjs");
  fs.writeFileSync(script, "console.log(JSON.stringify({ argv: process.argv.slice(2), socket: process.env.GANTRY_BROKER_SOCKET, marker: process.env.OG_LAUNCH_MARKER ?? null }));\n");
  const env = f.env;
  env.OG_LAUNCH_MARKER = "kept $HOME `x` 'q'";
  const r = await run(f, [process.execPath, script, "a b", "", "$HOME", "--", "*"]);
  assert.equal(r.code, 0, r.err);
  const line = r.out.split("\n").find((l) => l.startsWith('{"argv"'));
  assert.ok(line, r.out);
  assert.deepEqual(JSON.parse(line), { argv: ["a b", "", "$HOME", "--", "*"], socket: f.socket, marker: "kept $HOME `x` 'q'" });
});
