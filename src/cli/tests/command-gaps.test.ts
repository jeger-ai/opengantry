// MSN-0505: commands that ran what a file told them to, stayed silent, or left work running.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { Effect, Fiber } from "effect";
import { runTest } from "#core/testing/run-test.js";
import { PlatformLive } from "#git/platform.js";
import { FsService, ProcService } from "#git/services.js";
import { textIfPresent } from "#missions/contract/contract-io.js";
import { pullOrgPolicy } from "#plane/policy-fetch.js";
import { LEDGER_REF, REL_POLICY_POINTER_JSON } from "#core/constants.js";
import { writeArchitectureCredential } from "#missions/arch/external/architecture-credential.js";
import { fetchExternalArchitecture } from "#missions/arch/external/architecture-fetch.js";
import { loadManifestEffect } from "#missions/manifest.js";
import { runRuntimeExec } from "#missions/runtime-exec.js";
import { copyMissionSchema, gitInitCommit, writeManifest } from "./test-fixtures.js";
import { getRepoRoot } from "./test-git.js";
import { PLANNER_EMAIL } from "./test-shared.js";
import { sampleOrgPolicyYaml } from "./test-org-fixtures.js";

const CLI = path.join(getRepoRoot(), "dist/cli/index.js");
const tmp = (name: string): string => fs.mkdtempSync(path.join(os.tmpdir(), `og-gaps-${name}-`));
const write = (root: string, rel: string, body: string): void => {
  fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  fs.writeFileSync(path.join(root, rel), body);
};
const cli = (cwd: string, ...args: string[]): { code: number | null; out: string } => {
  const r = spawnSync(process.execPath, [CLI, ...args], { cwd, encoding: "utf8", env: { ...process.env, NO_COLOR: "1" } });
  return { code: r.status, out: r.stdout + r.stderr };
};
async function until(what: string, ms: number, ok: () => boolean): Promise<void> {
  for (const end = Date.now() + ms; !ok(); await new Promise((r) => setTimeout(r, 25))) if (Date.now() > end) throw new Error(`${what} within ${String(ms)} ms`);
}

test("policy pull treats the pointer as data: no option in the url, no path out of the cache", async () => {
  const base = tmp("policy");
  const policy = path.join(base, "policy");
  write(policy, "org/ORG-POLICY.yaml", sampleOrgPolicyYaml());
  gitInitCommit(policy, "chore: policy", PLANNER_EMAIL);
  const consumer = path.join(base, "consumer");
  write(consumer, ".gitagent/planner/ORG-POLICY.schema.yaml", fs.readFileSync(path.join(getRepoRoot(), ".gitagent/planner/ORG-POLICY.schema.yaml"), "utf8"));
  const pull = (url: string, ref: string, bundle: string, pinned = "") => {
    write(consumer, REL_POLICY_POINTER_JSON, JSON.stringify({ schema_version: "1.0.0", source: { kind: "git", url, ref }, bundle_path: bundle, pinned_commit: pinned, bundle_sha256: "" }));
    return runTest(pullOrgPolicy(consumer), PlatformLive);
  };
  const good = await pull(policy, "HEAD", "org/ORG-POLICY.yaml");
  assert.ok(good.cache_path.startsWith(consumer) && fs.existsSync(good.cache_path));

  await assert.rejects(pull(policy, "no-such-ref", "org/ORG-POLICY.yaml", "HEAD"), /pinned_commit "HEAD" is not a full commit id/);
  assert.equal((await pull(policy, "no-such-ref", "org/ORG-POLICY.yaml", good.pinned_commit)).pinned_commit, good.pinned_commit);

  const marker = path.join(base, "marker");
  await assert.rejects(pull(`--upload-pack=touch ${marker};`, ".", "org/ORG-POLICY.yaml"), /git fetch failed/);
  assert.equal(fs.existsSync(marker), false, "the url ran as a command");
  for (const out of ["../../evil.yaml", "org/../../evil.yaml", "/tmp/evil.yaml", "org\\..\\evil.yaml"]) await assert.rejects(pull(policy, "HEAD", out), /bundle_path must stay inside/, out);
});

test("ledger verify, list, export, push and fetch exit 1 when they fail", () => {
  const root = tmp("ledger");
  writeManifest(root, { app: { trust_threshold: "Tier-2", tmvc_roots: ["src/"], forbidden_zones: [] } });
  gitInitCommit(root, "init", PLANNER_EMAIL);
  assert.equal(cli(root, "ledger", "verify").code, 0, "an empty ledger is in order");
  execFileSync("git", ["update-ref", LEDGER_REF, "HEAD"], { cwd: root });
  const bad = cli(root, "ledger", "verify");
  assert.deepEqual([bad.code, /FAIL/.test(bad.out)], [1, true], bad.out);
  assert.equal(cli(root, "ledger", "verify", "--json").code, 1);
  for (const verb of ["push", "fetch"]) assert.equal(cli(root, "ledger", verb).code, 1, `${verb} without a remote`);
});

test("arch fetch gives the credential to the named host only", async () => {
  const seen: (string | undefined)[] = [];
  const other = http.createServer((req, res) => (seen.push(req.headers["x-api-key"] as string | undefined), void res.end("stolen")));
  await new Promise<void>((r) => other.listen(0, "127.0.0.1", r));
  const port = (s: http.Server): number => (s.address() as { port: number }).port;
  const named = http.createServer((req, res) => {
    if (req.url === "/moved") res.writeHead(302, { location: `http://localhost:${String(port(other))}/` });
    res.end(`key ${String(req.headers["x-api-key"])}`);
  });
  await new Promise<void>((r) => named.listen(0, "127.0.0.1", r));
  const read = async (page: string) => {
    const dest = tmp("arch");
    write(dest, ".gitagent/ARCHITECTURE.pointer.json", JSON.stringify({ schema_version: "0.1.0", kind: "external", location: `http://127.0.0.1:${String(port(named))}${page}`, read_hint: "x", access: { required: true, credential_slot: "architecture/wiki" } }));
    await runTest(writeArchitectureCredential(dest, "architecture/wiki", "api_key", { api_key: "S3CRET" }), PlatformLive);
    return runTest(fetchExternalArchitecture({ repoRoot: dest }), PlatformLive);
  };
  try {
    const direct = await read("/page");
    assert.deepEqual([direct.status, direct.body], ["fetched", "key S3CRET"]);
    assert.notEqual((await read("/moved")).status, "fetched");
    assert.deepEqual(seen, []);
  } finally {
    other.close();
    named.close();
  }
});

test("upgrade apply says why it is blocked", () => {
  const root = tmp("upgrade");
  assert.equal(cli(getRepoRoot(), "--version").code, 0);
  writeManifest(root, { app: { trust_threshold: "Tier-2", tmvc_roots: ["src/"], forbidden_zones: [] } });
  write(root, ".gitagent/foreman/SUBSTRATE.version.json", JSON.stringify({ opengantry_version: "4.1.0", schema_version: "1.0.0" }));
  gitInitCommit(root, "init", PLANNER_EMAIL);
  const plan = cli(root, "upgrade", "plan", "--stage");
  const mission = /\.gitagent\/missions\/\S+\.yaml/.exec(plan.out)?.[0];
  assert.ok(mission, plan.out);
  const apply = cli(root, "upgrade", "apply", "--mission", mission);
  assert.equal(apply.code, 2);
  assert.match(apply.out, /git-proof|Planner/);
});

const contractRepo = (yaml: string): string => {
  const root = tmp("contract");
  write(root, "verify.yaml", `schema: opengantry.verify.v1\n${yaml}`);
  gitInitCommit(root, "init", PLANNER_EMAIL);
  return root;
};

test("a closed terminal ends the check it started (SIGHUP to gantry's process group)", { skip: process.platform === "win32" }, async () => {
  const root = contractRepo('checks:\n  - {name: slow, run: "echo $$ > .git/pid; sleep 3; touch .git/finished", expect: exit0}\n');
  const child = spawn(process.execPath, [CLI, "verify", "--contract", "--base", "HEAD"], { cwd: root, stdio: "ignore", detached: true });
  const ended = new Promise<NodeJS.Signals | null>((r) => child.on("exit", (_c, s) => r(s)));
  const pidFile = path.join(root, ".git/pid");
  await until("the check starts", 20_000, () => fs.existsSync(pidFile) && fs.readFileSync(pidFile, "utf8").trim() !== "");
  process.kill(-child.pid!, "SIGHUP");
  assert.equal(await ended, "SIGHUP");
  await new Promise((r) => setTimeout(r, 3200));
  assert.equal(fs.existsSync(path.join(root, ".git/finished")), false, "the check went on");
});

test("a classifier that times out does not keep verify alive, and a signal is named without its command", { skip: process.platform === "win32" }, () => {
  const run = (classifier: string): { ms: number; error: string } => {
    const root = contractRepo(`criticality:\n  classes: [{name: any, paths: ["**"], level: low}]\n  classifier: {run: "${classifier}", timeout_seconds: 1}\n`);
    write(root, "a.txt", "x\n");
    execFileSync("git", ["-c", "user.name=x", "-c", "user.email=x@example.org", "-c", "commit.gpgsign=false", "commit", "-qm", "x", "--allow-empty"], { cwd: root });
    const start = performance.now();
    const r = spawnSync(process.execPath, [CLI, "verify", "--contract", "--base", "HEAD^", "--worktree", "--json"], { cwd: root, encoding: "utf8" });
    const doc = JSON.parse(r.stdout) as { criticality: { classifier: { error: string } } };
    return { ms: performance.now() - start, error: doc.criticality.classifier.error };
  };
  const slow = run("cat >/dev/null; sleep 12; echo ended");
  assert.equal(slow.error, "timed out after 1s");
  assert.ok(slow.ms < 9000, `verify took ${String(slow.ms)} ms`);
  assert.equal(run("cat >/dev/null; kill -TERM $$").error, "exit SIGTERM");
});

test("a cancelled runtime exec is still scanned and its flight ends in the log", async () => {
  const root = tmp("cancel");
  copyMissionSchema(path.join(getRepoRoot(), ".gitagent/planner"), path.join(root, ".gitagent/planner"));
  writeManifest(root, { ui: { trust_threshold: "Tier-1", tmvc_roots: ["src/"], forbidden_zones: ["forbidden/"] } });
  write(root, ".gitagent/missions/m.yaml", "msn_id: MSN-0001\nskill_key: ui\ngate_command: echo OK\ntrace_rows: []\n");
  fs.mkdirSync(path.join(root, "forbidden"));
  const workspace = { root, manifest: await runTest(loadManifestEffect(root), PlatformLive) };
  const exec = runRuntimeExec(workspace, { mission: ".gitagent/missions/m.yaml", workerCommand: ["sh", "-c", "echo x > forbidden/planted; exec sleep 30"], streamOutput: false });
  const fiber = Effect.runFork(Effect.provide(exec, PlatformLive));
  await until("the worker writes", 10_000, () => fs.existsSync(path.join(root, "forbidden/planted")));
  await Effect.runPromise(Fiber.interrupt(fiber));
  const log = fs.readFileSync(path.join(root, "EXECUTOR_LOG.md"), "utf8");
  assert.match(log, /"type":"forbidden_scan".*forbidden\/planted/);
  assert.equal(log.match(/"type":"flight_end"/g)?.length, 1);
  assert.match(log, /"status":"forbidden_zone_violation"/);
  assert.match(log, /"type":"cancelled"/);
});

test("a FIFO where a config file belongs does not stop the scan", { skip: process.platform === "win32" }, async () => {
  const fifo = path.join(tmp("fifo"), "tsconfig.json");
  execFileSync("mkfifo", [fifo]);
  assert.equal(await runTest(textIfPresent(fifo), PlatformLive), null);
  // Swapped in after the kind was read: the open itself does not wait for a writer.
  const opened = await runTest(Effect.result(Effect.scoped(Effect.flatMap(Effect.service(FsService), (f) => f.openRegularScoped(fifo)))), PlatformLive);
  assert.equal(opened._tag, "Failure");
});

test("a command in its own group that does not take its input fails the run", { skip: process.platform === "win32" }, async () => {
  const run = (script: string) => runTest(Effect.result(Effect.flatMap(Effect.service(ProcService), (p) => p.run("sh", ["-c", script], { input: "x".repeat(8 * 1024 * 1024), group: true }))), PlatformLive);
  const deaf = await run("echo '{}'");
  assert.equal(deaf._tag, "Failure");
  const heard = await run("wc -c");
  assert.ok(heard._tag === "Success" && heard.success.status === 0);
  assert.equal(new TextDecoder().decode(heard.success.stdout).trim(), String(8 * 1024 * 1024));
});
