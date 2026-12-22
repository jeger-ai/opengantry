import { gitOutput } from "./test-git.js";
import { bridgePlatform } from "#git/bridge-platform.js";
import { runBridgeSync } from "#core/run-bridge.js";
import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { verifyFactoryCandidate } from "#verify/run.js";
import type { VerifyInput } from "#verify/run.js";

const label = "ui/label";
const assertion = "checks/label";
const manifest = ".gitagent/foreman/MANIFEST.yaml";
const gate = "a".repeat(64);

function fixture(t: TestContext, initialAssertion: string | Buffer = 'expect(button).toEqual("Settings")') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "factory-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const git = (...args: string[]) => gitOutput(root, args).trim();
  const write = (file: string, body: string | Buffer) => {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), body);
  };
  function commit() {
    git("add", "-A");
    git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.org",
      "-c", "commit.gpgsign=false", "commit", "-qm", "fixture");
    return git("rev-parse", "HEAD");
  }
  git("init", "-q");
  write(label, "Settings");
  write(assertion, initialAssertion);
  write("src/cli/tool", "old");
  write(manifest, "policy");
  write(".gitignore", "*.local\n");
  const base = commit();
  const job = { repository: "demo", workItem: "rename", attempt: "1", record: "approval", base };
  function input(candidate: string): VerifyInput {
    return {
      schema: "opengantry.factory.verify.v1", job,
      authorization: { ...job, allowed: [label], gates: [gate] }, candidate,
      policy: { base, forbidden: [manifest, ".github/workflows"], tier2: ["src/cli"], tier3: ["auth"],
        protectedChecks: [assertion], executableChanges: [] },
      inventory: { candidate, dirty: [] }, evidence: [{ candidate, record: job.record, gate, passed: true }], amendments: [],
    };
  }
  return { root, write, git, commit, input, base };
}

test("approved rename passes; inventory, evidence and approval must belong to this candidate and job", t => {
  const f = fixture(t);
  f.write(label, "Preferences");
  const input = f.input(f.commit());
  assert.equal(runBridgeSync(verifyFactoryCandidate(f.root, input), bridgePlatform()).eligible, true);
  for (const [code, mutate] of [
    ["authorization_mismatch", (v: VerifyInput) => { v.authorization.attempt = "another"; }],
    ["dirty_handoff", (v: VerifyInput) => { v.inventory.dirty.push("ui/untracked"); }],
    ["stale_inventory", (v: VerifyInput) => { v.inventory.candidate = f.base; }],
    ["policy_mismatch", (v: VerifyInput) => { v.policy.base = v.candidate; }],
    ["gate_unsatisfied", (v: VerifyInput) => { v.evidence[0]!.passed = false; }],
    ["gate_unsatisfied", (v: VerifyInput) => { v.evidence[0]!.candidate = f.base; }],
  ] as const) {
    const changed = structuredClone(input);
    mutate(changed);
    assert.deepEqual(runBridgeSync(verifyFactoryCandidate(f.root, changed), bridgePlatform()).findings.map(row => row.code), [code]);
  }
  assert.throws(() => runBridgeSync(verifyFactoryCandidate(f.root, { ...input, risk_keywords: ["safe"] }), bridgePlatform()));
});

test("declaring policy or workflow files cannot authorize them; scope violations accumulate", t => {
  const f = fixture(t);
  for (const file of [manifest, ".github/workflows/build", "ui/extra", "src/cli/tool"]) f.write(file, "changed");
  const v = f.input(f.commit());
  v.authorization.allowed.push(manifest, ".github/workflows/build");
  assert.deepEqual(runBridgeSync(verifyFactoryCandidate(f.root, v), bridgePlatform()).findings, [
    { code: "forbidden", subject: manifest }, { code: "forbidden", subject: ".github/workflows/build" },
    { code: "undeclared", subject: "src/cli/tool" }, { code: "tier2_trace_review", subject: "src/cli/tool" },
    { code: "undeclared", subject: "ui/extra" },
  ]);
});

test("moving a Tier 2 file retains its source obligations", t => {
  const f = fixture(t);
  f.git("mv", "src/cli/tool", "ui/tool");
  const v = f.input(f.commit());
  v.authorization.allowed.push("ui/tool");
  assert.deepEqual(runBridgeSync(verifyFactoryCandidate(f.root, v), bridgePlatform()).findings, [
    { code: "undeclared", subject: "src/cli/tool" }, { code: "tier2_trace_review", subject: "src/cli/tool" },
  ]);
});

test("tree modes block symlink, gitlink and executable changes at approved paths", t => {
  const f = fixture(t);
  fs.chmodSync(path.join(f.root, label), 0o755);
  fs.symlinkSync("../src/cli/tool", path.join(f.root, "ui/link"));
  f.git("update-index", "--add", "--cacheinfo", "160000," + f.base + ",ui/module");
  f.git("add", label, "ui/link");
  f.git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.org", "-c", "commit.gpgsign=false", "commit", "-qm", "modes");
  const v = f.input(f.git("rev-parse", "HEAD"));
  v.authorization.allowed.push("ui/module", "ui/link");
  assert.deepEqual(runBridgeSync(verifyFactoryCandidate(f.root, v), bridgePlatform()).findings.map(row => row.code),
    ["executable_change", "restricted_entry", "restricted_entry"]);
});

test("approval covers exactly one literal in a pinned assertion", t => {
  const f = fixture(t);
  const newCheck = 'expect(button).toEqual("Preferences")';
  f.write(assertion, newCheck);
  const v = f.input(f.commit());
  v.authorization.allowed.push(assertion);
  assert.equal(runBridgeSync(verifyFactoryCandidate(f.root, v), bridgePlatform()).findings[0]?.code, "protected_check");
  v.amendments.push({ record: v.job.record, approver: "owner", path: assertion,
    baseBlob: f.git("rev-parse", f.base + ":" + assertion), offset: newCheck.indexOf('"'),
    oldLiteral: "Settings", newLiteral: "Preferences" });
  assert.equal(runBridgeSync(verifyFactoryCandidate(f.root, v), bridgePlatform()).eligible, true);
  f.write(assertion, newCheck.replace("button", "other"));
  const changed = f.input(f.commit());
  changed.authorization = v.authorization;
  changed.amendments = v.amendments;
  assert.equal(runBridgeSync(verifyFactoryCandidate(f.root, changed), bridgePlatform()).findings[0]?.code, "protected_check");
});

test("trusted inventory catches a loose file; repair constructs a clean candidate from the base", t => {
  const f = fixture(t);
  f.write(label, "Preferences");
  f.write("ui/incidental", "extra");
  const rejected = f.input(f.commit());
  f.write("ui/loose", "input");
  f.write("ui/worker.local", "ignored build input");
  f.git("config", "factory.worker", "yes");
  rejected.inventory.dirty = f.git("ls-files", "--others", "--exclude-standard", "-z").split("\0").filter(Boolean);
  assert.deepEqual(runBridgeSync(verifyFactoryCandidate(f.root, rejected), bridgePlatform()).findings, [
    { code: "dirty_handoff", subject: "ui/loose" }, { code: "undeclared", subject: "ui/incidental" },
  ]);
  const clean = fs.mkdtempSync(path.join(os.tmpdir(), "factory-clean-"));
  t.after(() => fs.rmSync(clean, { recursive: true, force: true }));
  gitOutput(clean, ["clone", "-q", "--no-local", f.root, "."]);
  gitOutput(clean, ["checkout", "-q", "--detach", f.base]);
  gitOutput(clean, ["restore", "--source", rejected.candidate, "--staged", "--worktree", "--", label]);
  gitOutput(clean, ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.org",
    "-c", "commit.gpgsign=false", "commit", "-qm", "repair"]);
  const repaired = f.input(gitOutput(clean, ["rev-parse", "HEAD"]).trim());
  assert.equal(fs.existsSync(path.join(clean, "ui/loose")), false);
  assert.equal(fs.existsSync(path.join(clean, "ui/incidental")), false);
  assert.equal(fs.existsSync(path.join(clean, "ui/worker.local")), false);
  assert.throws(() => gitOutput(clean, ["config", "--local", "--get", "factory.worker"]));
  repaired.evidence[0]!.passed = fs.readFileSync(path.join(clean, label), "utf8") === "Preferences";
  assert.equal(runBridgeSync(verifyFactoryCandidate(clean, { ...repaired, evidence: rejected.evidence }), bridgePlatform()).eligible, false);
  assert.equal(runBridgeSync(verifyFactoryCandidate(clean, repaired), bridgePlatform()).eligible, true);
});

test("Tier 3, ambiguous paths, missing gates and duplicate evidence fail closed", t => {
  const f = fixture(t);
  f.write("auth/action", "change");
  f.write("authentic/label", "change");
  const v = f.input(f.commit());
  v.authorization.allowed.push("auth/action", "authentic/label");
  const result = () => runBridgeSync(verifyFactoryCandidate(f.root, v), bridgePlatform());
  assert.deepEqual(result().findings, [{ code: "tier3_review", subject: "auth/action" }]);
  v.evidence.push({ ...v.evidence[0]! });
  assert.ok(result().findings.some(row => row.code === "gate_unsatisfied"));
  v.authorization.gates = [];
  assert.throws(result);
  v.authorization.gates = [gate];
  for (const unsafe of ["../label", "/ui/label", "ui//label", "ui/./label", ".git/config", "ui\\label"]) {
    v.authorization.allowed = [unsafe];
    assert.throws(result);
  }
});

test("a gitlink pointer update on an already allowed path still blocks", t => {
  const f = fixture(t);
  f.git("update-index", "--add", "--cacheinfo", "160000," + f.base + ",ui/module");
  const commitIndex = () => {
    f.git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.org", "-c", "commit.gpgsign=false", "commit", "-qm", "pointer");
    return f.git("rev-parse", "HEAD");
  };
  const base = commitIndex();
  f.git("update-index", "--cacheinfo", "160000," + base + ",ui/module");
  const v = f.input(commitIndex());
  v.job.base = v.authorization.base = v.policy.base = base;
  v.authorization.allowed.push("ui/module");
  assert.deepEqual(runBridgeSync(verifyFactoryCandidate(f.root, v), bridgePlatform()).findings, [{ code: "restricted_entry", subject: "ui/module" }]);
});

test("literal approvals preserve exact bytes, UTF-16 offsets, BOM and empty values", t => {
  const prefix = "\uFEFF🚦�: ";
  for (const [oldLiteral, newLiteral] of [["", "ready"], ["ready", ""], ["ready", "�"]] as const) {
    const f = fixture(t, prefix + JSON.stringify(oldLiteral));
    const evaluate = (bytes: Buffer) => {
      f.write(assertion, bytes);
      const v = f.input(f.commit());
      v.authorization.allowed.push(assertion);
      v.amendments.push({ record: v.job.record, approver: "owner", path: assertion,
        baseBlob: f.git("rev-parse", f.base + ":" + assertion), offset: prefix.length, oldLiteral, newLiteral });
      return runBridgeSync(verifyFactoryCandidate(f.root, v), bridgePlatform());
    };
    const valid = Buffer.from(prefix + JSON.stringify(newLiteral));
    assert.equal(evaluate(valid).eligible, true);
    const pos = valid.indexOf(Buffer.from("�"));
    const malformed = Buffer.concat([valid.subarray(0, pos), Buffer.from([0xff]), valid.subarray(pos + 3)]);
    assert.equal(evaluate(malformed).findings[0]?.code, "protected_check");
  }
});

test("an invalid UTF-8 base cannot authorize a text amendment", t => {
  const f = fixture(t, Buffer.from([0xff, 34, 97, 34]));
  f.write(assertion, '�"b"');
  const v = f.input(f.commit());
  v.authorization.allowed.push(assertion);
  v.amendments.push({ record: v.job.record, approver: "owner", path: assertion,
    baseBlob: f.git("rev-parse", f.base + ":" + assertion), offset: 1, oldLiteral: "a", newLiteral: "b" });
  assert.equal(runBridgeSync(verifyFactoryCandidate(f.root, v), bridgePlatform()).findings[0]?.code, "protected_check");
});

// MSN-0442 (#400 S2.8c, spec v5.4 C2, ADR-0065): structured test evidence for the gates in authorization.testGates.
test("A2.19: a test gate needs a report; R1 nothing ran; R2 a drop needs a testCount floor, and no base report fails closed", t => {
  const f = fixture(t);
  f.write(label, "Preferences");
  const input = f.input(f.commit());
  const report = (executed: number) => ({ collected: executed + 2, executed, passed: executed - 1, failed: 1, skipped: 2 });
  const judge = (baseExecuted: number, executed: number, mutate: (v: VerifyInput) => void = () => {}) => {
    const v = structuredClone(input);
    v.authorization.testGates = [gate];
    v.evidence[0]!.report = executed === 0 ? { collected: 0, executed: 0, passed: 0, failed: 0, skipped: 0 } : report(executed);
    v.baseEvidence = [{ gate, candidate: f.base, report: baseExecuted === 0 ? { collected: 0, executed: 0, passed: 0, failed: 0, skipped: 0 } : report(baseExecuted) }];
    mutate(v);
    return runBridgeSync(verifyFactoryCandidate(f.root, v), bridgePlatform()).findings.map(row => row.code);
  };
  const floor = (value: number, record = "approval") => (v: VerifyInput) => {
    v.amendments.push({ kind: "testCount", record, approver: "owner", gate, floor: value });
  };
  assert.deepEqual(judge(10, 10), [], "same count: eligible");
  assert.deepEqual(judge(10, 12), [], "more tests: eligible");
  assert.deepEqual(judge(10, 10, v => { delete v.evidence[0]!.report; }), ["gate_unsatisfied"], "a test gate without a report");
  assert.deepEqual(judge(10, 10, v => { v.evidence[0]!.passed = false; }), ["gate_unsatisfied"], "reported once, not judged further");
  assert.deepEqual(judge(0, 0), ["gate_no_tests"], "R1: nothing ran");
  assert.deepEqual(judge(10, 8), ["test_count_drop"], "R2: fewer tests than at the base");
  assert.deepEqual(judge(10, 8, floor(8)), [], "an approved floor at or below the count");
  assert.deepEqual(judge(10, 8, floor(9)), ["test_count_drop"], "a floor above the count does not cover it");
  assert.deepEqual(judge(10, 8, floor(8, "another")), ["test_count_drop"], "a floor for another record does not count");
  assert.deepEqual(judge(10, 10, v => { delete v.baseEvidence; }), ["test_count_unknown"], "no base report: fail closed");
  assert.deepEqual(judge(10, 10, v => { v.baseEvidence![0]!.candidate = v.candidate; }), ["test_count_unknown"], "a base report not bound to policy.base");
});

test("A2.20: without testGates the reports are not judged; reports, test gates and floors are validated as input", t => {
  const f = fixture(t);
  f.write(label, "Preferences");
  const input = f.input(f.commit());
  const nothingRan = structuredClone(input);
  nothingRan.evidence[0]!.report = { collected: 0, executed: 0, passed: 0, failed: 0, skipped: 0 };
  assert.deepEqual(runBridgeSync(verifyFactoryCandidate(f.root, nothingRan), bridgePlatform()).findings, []);
  const invalid: ((v: VerifyInput) => void)[] = [
    v => { v.evidence[0]!.report = { collected: 5, executed: 3, passed: 1, failed: 1, skipped: 0 }; },
    v => { v.evidence[0]!.report = { collected: 2, executed: 2, passed: 2, failed: 0, skipped: 1 }; },
    v => { v.authorization.testGates = ["b".repeat(64)]; },
    v => { v.amendments.push({ kind: "testCount", record: "approval", approver: "owner", gate, floor: -1 }); },
  ];
  for (const mutate of invalid) {
    const v = structuredClone(input);
    mutate(v);
    assert.throws(() => runBridgeSync(verifyFactoryCandidate(f.root, v), bridgePlatform()));
  }
});

// MSN-0443 (#400 S2.8d, spec v5.4 C1): runner config needs a human whatever the policy says.
test("A2.21: every runner config file, at the root and nested, reports runner_config; near misses and a prefix policy do not change", t => {
  const files = ["pytest.ini", "tox.ini", "setup.cfg", "pyproject.toml", "conftest.py", "vitest.config.ts", "vitest.workspace.json", "jest.config.mjs", ".mocharc.yml"];
  for (const dir of ["", "ui/pkg/"]) {
    for (const file of files) {
      const f = fixture(t);
      f.write(`${dir}${file}`, "changed");
      const v = f.input(f.commit());
      v.authorization.allowed.push(`${dir}${file}`);
      assert.deepEqual(runBridgeSync(verifyFactoryCandidate(f.root, v), bridgePlatform()).findings, [{ code: "runner_config", subject: `${dir}${file}` }], `${dir}${file}`);
    }
  }
  const f = fixture(t);
  for (const near of ["ui/jest.config", "pyproject.toml.bak", "ui/xconftest.py"]) f.write(near, "changed");
  f.write("src/cli/conftest.py", "changed");
  const v = f.input(f.commit());
  v.authorization.allowed.push("ui/jest.config", "pyproject.toml.bak", "ui/xconftest.py", "src/cli/conftest.py");
  assert.deepEqual(runBridgeSync(verifyFactoryCandidate(f.root, v), bridgePlatform()).findings, [
    { code: "tier2_trace_review", subject: "src/cli/conftest.py" }, { code: "runner_config", subject: "src/cli/conftest.py" },
  ], "near misses pass, and the prefix policy keeps its own finding beside runner_config");
});
