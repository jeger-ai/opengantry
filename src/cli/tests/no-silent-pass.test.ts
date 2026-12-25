// MSN-0511: what a check cannot read, or would ignore, stops it. Each case passed before.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expectRefusal, runTest } from "#core/testing/run-test.js";
import { PlatformLive } from "#git/platform.js";
import { GXT_ERROR } from "#core/error-codes.js";
import { appendLedgerIfEnabled } from "#missions/ledger/ledger-append.js";
import { LEDGER_REF, REL_POLICY_POINTER_JSON } from "#core/constants.js";
import { resolveOrgPolicy } from "#plane/policy-resolve.js";
import { countTestSignals } from "#verify/test-integrity.js";
import { VerifyLive } from "#verify/live.js";
import { checkVerifyResult, runVerifyContract } from "#verify/run.js";
import { gitInitCommit, writeMiniGantryRepo } from "./test-fixtures.js";
import { getRepoRoot } from "./test-git.js";
import { sampleOrgPolicyYaml, writeOrgPolicyRepo } from "./test-org-fixtures.js";
import { PLANNER_EMAIL } from "./test-shared.js";

const CLI = path.join(getRepoRoot(), "dist/cli/index.js");
const tmp = (name: string): string => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `og-silent-${name}-`)));
const cli = (cwd: string, ...args: string[]): { code: number | null; out: string } => {
  const r = spawnSync(process.execPath, [CLI, ...args], { cwd, encoding: "utf8", env: { ...process.env, NO_COLOR: "1", GANTRY_PLANNER_EMAILS: PLANNER_EMAIL } });
  return { code: r.status, out: r.stdout + r.stderr };
};
const MISSION = ".gitagent/missions/m.yaml";

function missionRepo(name: string, config: string): string {
  const root = tmp(name);
  writeMiniGantryRepo(root, getRepoRoot());
  fs.writeFileSync(path.join(root, ".gitagent/config.yaml"), config);
  gitInitCommit(root, "[MSN-0999] legislate", PLANNER_EMAIL);
  return root;
}

test("a config typo stops verify, and doctor names it", async (t) => {
  await t.test("control: off lets the unsigned stamp through git-proof", () => {
    const root = missionRepo("config-off", "planner_signature: off\n");
    assert.doesNotMatch(cli(root, "verify", "--mission", MISSION).out, /GXT_PARSE_ERROR|PLANNER_STAMP_UNSIGNED/);
    assert.doesNotMatch(cli(root, "doctor").out, /config\.yaml: /);
  });
  for (const [name, config, why] of [
    ["value", "planner_signature: required\n", /planner_signature must be off, warn, require \(got "required"\)/],
    ["key", "planer_signature: require\n", /unknown key planer_signature/],
    ["syntax", "planner_signature: [require\n", /config\.yaml: /],
  ] as const) {
    await t.test(name, () => {
      const root = missionRepo(`config-${name}`, config);
      const verify = cli(root, "verify", "--mission", MISSION);
      assert.notEqual(verify.code, 0);
      assert.match(verify.out, why);
      if (name !== "syntax") assert.match(verify.out, /GXT_PARSE_ERROR/);
      assert.doesNotMatch(verify.out, /planner set|MISSION_UNSTAMPED/, "no advice that leads away from the file");
      const doctor = cli(root, "doctor");
      assert.notEqual(doctor.code, 0);
      assert.match(doctor.out, why);
    });
  }
  await t.test("nothing that owes the ledger an entry goes on: not the append, not policy pull, not break-glass", async () => {
    const root = missionRepo("config-ledger", "ledger:\n  mode: On\n");
    await expectRefusal(appendLedgerIfEnabled(root, "receipt", "MSN-0999", { verify_status: "passed" }), GXT_ERROR.PARSE_ERROR, PlatformLive);
    const policy = tmp("policy-source");
    fs.writeFileSync(path.join(policy, "ORG-POLICY.yaml"), sampleOrgPolicyYaml());
    gitInitCommit(policy, "chore: policy", PLANNER_EMAIL);
    const pointer = path.join(root, REL_POLICY_POINTER_JSON);
    const scaffold = JSON.stringify({ schema_version: "1.0.0", source: { kind: "git", url: policy, ref: "HEAD" }, bundle_path: "ORG-POLICY.yaml", pinned_commit: "", bundle_sha256: "" });
    fs.writeFileSync(pointer, scaffold);
    const pull = cli(root, "policy", "pull");
    assert.deepEqual([pull.code === 0, /ledger\.mode must be off, local/.test(pull.out)], [false, true], pull.out);
    assert.equal(fs.readFileSync(pointer, "utf8"), scaffold, "the pin did not change");
    fs.writeFileSync(path.join(root, ".gitagent/config.yaml"), "ledger:\n  mode: local\n");
    const good = cli(root, "policy", "pull");
    assert.equal(good.code, 0, good.out);
    assert.match(cli(root, "ledger", "list").out, /policy_pin/, "control: a good config records the pin");
  });
});

test("a half-filled policy pointer is refused; the pinned one and the one gantry init writes are not", async () => {
  const resolve = (change: Record<string, unknown>) => {
    const root = tmp("policy");
    const { pointerPath } = writeOrgPolicyRepo(root, getRepoRoot());
    assert.equal(pointerPath, path.join(root, REL_POLICY_POINTER_JSON));
    fs.writeFileSync(pointerPath, JSON.stringify({ ...(JSON.parse(fs.readFileSync(pointerPath, "utf8")) as object), ...change }));
    return runTest(resolveOrgPolicy(root), PlatformLive);
  };
  const source = (url: string) => ({ kind: "git", url, ref: "refs/heads/main" });
  const pinned = await resolve({});
  assert.ok(pinned.ok && pinned.present && pinned.bundle !== null);
  const scaffold = await resolve({ source: source(""), pinned_commit: "", bundle_sha256: "" });
  assert.ok(scaffold.ok && !scaffold.present);
  for (const half of [{ pinned_commit: "main" }, { pinned_commit: "aaaaaaaaaaaa" }, { pinned_commit: "" }, { bundle_sha256: "" }, { pinned_commit: "", bundle_sha256: "" }, { source: source("") }]) {
    const r = await resolve(half);
    assert.ok(!r.ok, JSON.stringify(half));
    assert.equal(r.code, "GXT_POLICY_UNPINNED", JSON.stringify(half));
  }
});

test("verify refuses options it would ignore: --base with a mission, an empty signer", async () => {
  const root = missionRepo("options", "planner_signature: off\n");
  const based = cli(root, "verify", "--mission", MISSION, "--base", "HEAD");
  assert.deepEqual([based.code, /--base goes with --contract.*--base-ref/.test(based.out)], [2, true], based.out);
  assert.doesNotMatch(cli(root, "verify", "--mission", MISSION, "--base-ref", "HEAD").out, /goes with --contract/);
  for (const flags of [["--allowed-signers="], ["--check-result", "r.json"], ["--certificate-identity", "x"], ["--quick"], ["--out", "r.json"], ["--baseline-file", "b.json"]]) {
    const r = cli(root, "verify", "--mission", MISSION, ...flags);
    assert.deepEqual([r.code, r.out.includes(`${flags[0]!.replace("=", "")} goes with --contract`)], [2, true], r.out);
  }

  fs.writeFileSync(path.join(root, "verify.yaml"), "schema: opengantry.verify.v1\nchecks: [{ name: ok, run: 'true', expect: exit0 }]\n");
  gitInitCommit(root, "contract", PLANNER_EMAIL);
  const base = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
  const result = path.join(tmp("result"), "result.json");
  fs.writeFileSync(result, JSON.stringify(await runTest(runVerifyContract({ cwd: root, base }), VerifyLive)));
  const check = (...flags: string[]) => cli(root, "verify", "--contract", "--base", base, "--check-result", result, ...flags);
  assert.equal(check().code, 0, "control: no signature asked for");
  for (const flags of [["--allowed-signers="], ["--certificate-identity="], ["--certificate-identity=x", "--certificate-oidc-issuer="]]) {
    const r = check(...flags);
    assert.deepEqual([r.code, / is empty: the signature would not be checked/.test(r.out)], [2, true], `${flags.join(" ")}: ${r.out}`);
  }
  const checked = await runTest(checkVerifyResult(result, { cwd: root, base, allowedSigners: "" }), VerifyLive);
  assert.deepEqual(checked.problems, ["the result is not signed"]);
  const ran = path.join(tmp("ran"), "marker");
  fs.writeFileSync(path.join(root, "verify.yaml"), `schema: opengantry.verify.v1\nchecks: [{ name: ok, run: "touch '${ran}'", expect: exit0 }]\n`);
  gitInitCommit(root, "contract that leaves a mark", PLANNER_EMAIL);
  const contract = (...flags: string[]) => cli(root, "verify", "--contract", "--base", "HEAD", ...flags);
  for (const flags of [["--check-result="], ["--check-result", ""], ["--check-result", " "], ["--check-result=", "--worktree"]]) {
    const r = contract(...flags);
    assert.deepEqual([r.code, /--check-result is empty/.test(r.out), fs.existsSync(ran)], [2, true, false], r.out);
  }
  for (const flags of [["--changed-missions"], ["--record"], ["--ci"], ["--base-ref", "HEAD"], ["--mission", MISSION]]) {
    const r = contract(...flags);
    assert.deepEqual([r.code, r.out.includes(`--contract and ${flags[0]!} are separate modes`), fs.existsSync(ran)], [2, true, false], r.out);
  }
  assert.deepEqual([contract("--json").code, fs.existsSync(ran)], [0, true], "control: the check runs");
});

test("ledger list and export exit 1 and name the error when the chain is broken", () => {
  const root = missionRepo("ledger", "ledger:\n  mode: local\n");
  for (const verb of ["list", "export"]) assert.equal(cli(root, "ledger", verb).code, 0, `control: ${verb} of an empty ledger`);
  execFileSync("git", ["update-ref", LEDGER_REF, "HEAD"], { cwd: root });
  for (const verb of ["list", "export"]) {
    const r = cli(root, "ledger", verb);
    assert.deepEqual([r.code, /has no entry\.json/.test(r.out)], [1, true], `${verb}: ${r.out}`);
    assert.match(cli(root, "ledger", verb, "--json").out, /"status": ?"fail"/);
  }
});

test("a reason counts as a skip marker in the options of a test only", () => {
  const markers = (text: string): number => countTestSignals(text, "js").markers;
  for (const text of ['const opts = { skip: "a" };', 'assert.deepEqual(parse("--only x"), { only: "x" });', 'run({ todo: `later` });', 'row("skip", { skip: "why" });', 'test("a", () => { f("b", { skip: "x" }); });', 'test("a", function () { f({ skip: "x" }); });', 'test("a", () => { const o = { skip: "x" }; });', 'test("a", () => assert.deepEqual(parse(s), { skip: "x" }));', 'test("a", async (t) => run([{ todo: "x" }], { skip: "y" }));', 'it("a", () => ({ skip: "x" }));']) assert.equal(markers(text), 0, text);
  for (const text of ['test("a", { skip: "later" }, () => {});', "it('a', { timeout: 5, todo: 'x' }, f);", "describe(`a`, { skip: `x` }, f);", 'test(name, { skip: "x" }, f);', 'test("a, \\"b\\"",\n  {\n    timeout: 5,\n    skip: "x",\n  }, f);', 't.test("a", { skip: "x" }, f);', 'test("case " + suffix, { skip: "x" }, f);', 'test("a", { metadata: {}, skip: "x" }, f);', 'test(`a ${b(1)}`, { skip: "x" }, f);', 'const re = /\\(/; test("a", { skip: "x" }, f);', 'test("a", { timeout: /[(]/.test(name) ? 1 : 2, skip: "x" }, f);', 'test("a", { timeout: /[)}]/.test(name) ? 1 : 2, skip: "x" }, f);', 'test("a", { timeout: /[){]/.test(name) ? 1 : 2, skip: "x" }, f);', 'test("a", { plan: `\\n ( [ {\\n`, skip: "x" }, f);', 'test("a", { ...{ skip: "x" } }, f);', 'test("a", { signal: g(() => { h(); }), skip: "x" }, f);', 'const opts = { skip: true };', 'test("a", { only: true }, f);', 'test.skip("a", f);', 'test("a", () => f({ skip: "x" }), { skip: "y" });', 'test("a", { when: () => g(), skip: "x" }, f);', 'describe("a", () => test("b", { skip: "x" }, f));', 'test("a", enabled ? () => work() : { skip: "later" }, f);', 'test("a", enabled ? { skip: "later" } : () => work(), f);', 'test.concurrent.skip("a", f);', 'describe.sequential.only("a", f);', 'test.failing("a", f);', 'test.if(false)("a", f);', 'test.todoIf(true)("a", f);', 'xcontext("a", f);', 'xspecify("a", f);']) assert.equal(markers(text), 1, text);
});

test("counting reasons stays linear on a file that never closes its brackets", () => {
  const started = performance.now();
  assert.equal(countTestSignals('test("a", {\n'.repeat(40_000), "js").markers, 0);
  assert.equal(countTestSignals("t.".repeat(100_000), "js").markers, 0, "a long chain of names");
  assert.ok(performance.now() - started < 5_000);
});

test("a contract behind a link in the repository is refused: a change could turn the link to a looser one (MSN-0521)", { skip: process.platform === "win32" }, () => {
  const root = tmp("contract-link");
  const contract = (forbidden: string) => `schema: opengantry.verify.v1\nscope: { forbidden_paths: [${forbidden}] }\n`;
  for (const [dir, forbidden] of [["strict", "secrets"], ["loose", "nothing"]] as const) {
    fs.mkdirSync(path.join(root, "ci", dir), { recursive: true });
    fs.writeFileSync(path.join(root, "ci", dir, "verify.yaml"), contract(forbidden));
  }
  gitInitCommit(root, "base", PLANNER_EMAIL);
  const base = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
  const verify = (from = root, file = "ci/strict/verify.yaml") => cli(from, "verify", "--contract", file, "--base", base);
  fs.mkdirSync(path.join(root, "secrets"));
  fs.writeFileSync(path.join(root, "secrets/k"), "x\n");
  gitInitCommit(root, "secret", PLANNER_EMAIL);
  assert.match(verify().out, /forbidden path\(s\) changed/);
  const outer = `${root}-link`;
  fs.symlinkSync(root, outer);
  assert.match(verify(outer).out, /forbidden path\(s\) changed/, "a link outside the repository is nobody's change");
  assert.match(verify(root, path.join(outer, "ci/strict/verify.yaml")).out, /forbidden path\(s\) changed/);
  fs.rmSync(path.join(root, "ci/strict"), { recursive: true });
  fs.symlinkSync("loose", path.join(root, "ci/strict"));
  gitInitCommit(root, "a link to the looser contract", PLANNER_EMAIL);
  const alias = `${root}-alias`;
  fs.symlinkSync(path.join(outer, "ci/strict"), alias); // outside, by way of another one, to the link inside
  for (const file of [path.join(alias, "verify.yaml"), "ci/strict/verify.yaml", path.join(root, "ci/strict/verify.yaml"), path.join(outer, "ci/strict/verify.yaml")]) {
    const r = verify(root, file);
    assert.deepEqual([r.code, /lies behind the link ci\/strict/.test(r.out)], [2, true], r.out);
  }
});

test("a run that ends worse than at the base is not covered by the baseline, though it names only known failures (MSN-0521)", async () => {
  const root = tmp("baseline-exit");
  fs.writeFileSync(path.join(root, "verify.yaml"), "schema: opengantry.verify.v1\nchecks: [{ name: suite, run: sh suite.sh, expect: exit0, failures: '^FAIL (.*)$' }]\n");
  const suite = (body: string, message: string): void => (fs.writeFileSync(path.join(root, "suite.sh"), body), gitInitCommit(root, message, PLANNER_EMAIL));
  suite("echo FAIL known; echo FAIL other; exit 2\n", "suite");
  assert.equal(cli(root, "verify", "--contract", "--base", "HEAD", "--baseline").code, 0);
  gitInitCommit(root, "baseline", PLANNER_EMAIL);
  const base = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
  for (const [body, code] of [["echo FAIL known; exit 2\n", 0], ["echo FAIL known; exit 1\n", 0], ["echo FAIL known; echo crashed; exit 3\n", 1], ["echo FAIL new; exit 1\n", 1]] as const) {
    suite(body, body);
    const r = cli(root, "verify", "--contract", "--base", base);
    assert.equal(r.code, code, r.out);
    if (body.includes("crashed")) assert.match(r.out, /exit 3, and only exit 2 is in the baseline/);
  }
});
