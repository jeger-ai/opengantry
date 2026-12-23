// MSN-0485 (#400 S5.9a, owner decision): a signal ends `gantry npm ci` by that signal, after the npm it runs is stopped
// and its temporary folder is removed. In 4.1 both could be left behind.
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import https from "node:https";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { getRepoRoot } from "./test-git.js";
import { makeCert, makeRepo, npmTarball, npmTarHold, type Cert, type Pkg } from "./npm-ci-fixtures.js";

const CLI = path.join(getRepoRoot(), "dist", "cli", "index.js");
const T = { timeout: 60_000 };
let tmp: string;
let cert: Cert;
before(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "gantry-npm-ci-signal-")));
  cert = makeCert(tmp);
});
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const pkgs = (): Pkg[] => [{ location: "node_modules/a", name: "a", version: "1.0.0", tarball: npmTarball({ name: "a", version: "1.0.0" }) }];
const until = async (what: string, ready: () => boolean): Promise<void> => {
  for (let i = 0; !ready(); i += 1) {
    assert.ok(i < 600, `${what} within 30 s`);
    await new Promise((r) => setTimeout(r, 50));
  }
};
const running = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** Start `npm ci` with its own temp dir, signal it once `ready`, and return how it ended and what it left there. */
async function interrupted(name: string, registry: string, signal: NodeJS.Signals, ready: () => boolean, o: { node?: string; path?: string } = {}): Promise<{ signal: NodeJS.Signals | null; left: string[] }> {
  const { dir, base } = await makeRepo(tmp, { registry, deps: { a: "1.0.0" }, pkgs: pkgs() });
  const scratch = path.join(tmp, `scratch-${name}`);
  fs.mkdirSync(scratch);
  const child = spawn(o.node ?? process.execPath, [CLI, "npm", "ci", "--json", "--base", base], {
    cwd: dir,
    env: { PATH: o.path ?? process.env.PATH ?? "", HOME: tmp, TMPDIR: scratch, NODE_EXTRA_CA_CERTS: cert.certFile },
    stdio: "ignore",
  });
  const ended = new Promise<NodeJS.Signals | null>((resolve) => child.on("exit", (_code, s) => resolve(s)));
  try {
    await until(`${name}: ready`, ready);
    assert.ok(fs.readdirSync(scratch).some((f) => f.startsWith("gantry-npm-ci-")), "the work folder exists while it runs");
    child.kill(signal);
    return { signal: await ended, left: fs.readdirSync(scratch) };
  } finally {
    child.kill("SIGKILL");
  }
}

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  test(`npm ci: ${signal} during a download ends it by the signal and removes its work folder`, T, async (t) => {
    if (await npmTarHold() !== null) return t.skip("this node's npm is held before any download (issue #404)");
    let asked = 0;
    const server = https.createServer({ key: cert.key, cert: cert.cert }, () => void (asked += 1));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const r = await interrupted(`download-${signal}`, `https://127.0.0.1:${String((server.address() as AddressInfo).port)}/`, signal, () => asked > 0);
      assert.deepEqual(r, { signal, left: [] });
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });
}

test("npm ci: SIGTERM while npm runs stops that npm too", { ...T, skip: process.platform === "win32" }, async () => {
  // A node with no npm beside it, so the npm on PATH runs: one that records its pid and does not end.
  const node = path.join(tmp, "lone", "bin", "node");
  const bin = path.join(tmp, "stub");
  const pidFile = path.join(tmp, "npm.pid");
  fs.mkdirSync(path.dirname(node), { recursive: true });
  fs.mkdirSync(bin);
  fs.copyFileSync(process.execPath, node, fs.constants.COPYFILE_FICLONE);
  fs.writeFileSync(path.join(bin, "npm"), `#!/bin/sh\necho $$ > '${pidFile}'\nexec sleep 60\n`, { mode: 0o755 });
  const r = await interrupted("npm", "https://127.0.0.1:9/", "SIGTERM", () => fs.existsSync(pidFile) && fs.readFileSync(pidFile, "utf8").endsWith("\n"), { node, path: `${bin}:/usr/bin:/bin` });
  assert.deepEqual(r, { signal: "SIGTERM", left: [] });
  assert.equal(running(Number(fs.readFileSync(pidFile, "utf8"))), false, "npm is stopped");
});
