import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { createRequire } from "node:module";

import { gitInitCommit, writeMiniGantryRepo } from "./test-fixtures.js";
import { PLANNER_EMAIL, withPlannerEnv } from "./test-shared.js";
import * as kernel from "../kernel.js";
import { evaluateScope, isPromoteClassFunctionId } from "../kernel.js";
import type { Manifest } from "#core/manifest.js";
import type { ParsedMission } from "#core/mission-types.js";

const ROOT = path.resolve(import.meta.dirname, "../../..");

test("kernel exports: package subpaths resolve after build", () => {
  const kernelPath = path.join(ROOT, "dist/cli/kernel.js");
  assert.ok(fs.existsSync(kernelPath), "dist/cli/kernel.js must exist — run npm run build");
  const loaded = createRequire(import.meta.url)(kernelPath) as Record<string, unknown>;
  for (const name of ["evaluateScope", "verifyMissionEffect", "loadGovernanceBundleEffect", "buildVerifyResultPayloadEffect", "isRefusal"]) assert.equal(typeof loaded[name], "function", name);
});

test("kernel: verifyMissionEffect and loadGovernanceBundleEffect are Effects over KernelLive; a missing manifest is a refusal (#400 S6.2)", async () => {
  const { Effect, KernelLive } = kernel;
  const dest = fs.mkdtempSync(path.join(os.tmpdir(), "og-kernel-"));
  writeMiniGantryRepo(dest, ROOT);
  gitInitCommit(dest, "[MSN-0999] legislate mission", PLANNER_EMAIL);
  const missionRelPath = ".gitagent/missions/m.yaml";

  const bundle = await Effect.runPromise(kernel.loadGovernanceBundleEffect(dest, missionRelPath).pipe(Effect.provide(KernelLive)));
  assert.equal(bundle.mission.msnId, "MSN-0999");
  assert.equal(evaluateScope({ ...bundle, repoRelPath: ".gitagent/foreman/x" }).ok, false);

  const payload = await withPlannerEnv(() =>
    Effect.runPromise(kernel.verifyMissionEffect({ repoRoot: dest, missionRelPath, options: { executorLog: "EXECUTOR_LOG.md" } }).pipe(Effect.provide(KernelLive))),
  );
  assert.equal(payload.status, "passed", JSON.stringify(payload));

  const empty = fs.mkdtempSync(path.join(os.tmpdir(), "og-kernel-empty-"));
  const failed = await Effect.runPromise(Effect.flip(kernel.verifyMissionEffect({ repoRoot: empty, missionRelPath })).pipe(Effect.provide(KernelLive)));
  assert.ok(kernel.isRefusal(failed));
  assert.deepEqual([failed.gxtCode, failed.exitCode], ["GXT_MANIFEST_MISSING", 2]);
});

test("kernel: a broken manifest, mission or mission schema is a refusal that names the file, never a defect (MSN-0537, issue #549)", async () => {
  const { Effect, KernelLive } = kernel;
  const M = ".gitagent/missions/m.yaml", J = ".gitagent/foreman/MANIFEST.json", Y = ".gitagent/foreman/MANIFEST.yaml", S = ".gitagent/planner/MISSION.schema.yaml";
  const BROKEN = "a: [1\nb: }";
  const cases: [name: string, write: Record<string, string>, code: string, names: RegExp][] = [
    ["no path_risks", { [J]: JSON.stringify({ schema_version: "0.5.0", skills: { ui: { trust_threshold: "Tier-1", tmvc_roots: [], forbidden_zones: [] } }, risk_keywords: [] }) }, "GXT_MANIFEST_INVALID", /MANIFEST\.json: .*path_risks/],
    ["not JSON", { [J]: BROKEN }, "GXT_MANIFEST_INVALID", /MANIFEST\.json: /],
    ["both forms, one not YAML", { [Y]: BROKEN }, "GXT_MANIFEST_INVALID", /MANIFEST\.yaml or .*MANIFEST\.json: /],
    ["mission not YAML", { [M]: BROKEN }, "GXT_MISSION_SCHEMA_INVALID", /m\.yaml is not valid YAML/],
    ["mission schema not YAML", { [S]: BROKEN }, "GXT_MISSION_SCHEMA_INVALID", /MISSION\.schema\.yaml is not valid YAML/],
  ];
  for (const [name, write, code, names] of cases) {
    const dest = fs.mkdtempSync(path.join(os.tmpdir(), "og-kernel-broken-"));
    writeMiniGantryRepo(dest, ROOT);
    for (const [rel, text] of Object.entries(write)) fs.writeFileSync(path.join(dest, rel), text);
    const failed = await Effect.runPromise(Effect.flip(kernel.loadGovernanceBundleEffect(dest, M)).pipe(Effect.provide(KernelLive)));
    assert.ok(kernel.isRefusal(failed), name);
    assert.deepEqual([failed.gxtCode, failed.exitCode], [code, 2], name);
    assert.match(failed.message, names, name);
  }
});

test("evaluateScope and evaluateFunctionScope judge by the mission's contract too, which only narrows (MSN-0537, issue #549)", () => {
  const skill = (tmvc_roots: string[]) => ({ trust_threshold: "Tier-1", tmvc_roots, forbidden_zones: ["src/secret/"] });
  const manifest = { schema_version: "0.5.0", skills: { ui: skill(["src/"]) }, path_risks: {}, risk_keywords: [] };
  const mission = (skillKey: string, contract: object | null) => ({ skillKey, contract }) as unknown as ParsedMission;
  const narrow = mission("ui", { tmvc_roots: ["src/a"], forbidden_zones: ["src/a/x"] });
  const kind = (m: ParsedMission, repoRelPath: string) => evaluateScope({ manifest, mission: m, repoRelPath }).kind;
  assert.deepEqual(["src/a/1.ts", "src/b/1.ts", "src/a/x/1.ts", "docs/a.md", "EXECUTOR_LOG.md"].map((p) => kind(narrow, p)), ["allowed", "outside_tmvc", "forbidden_zone", "outside_tmvc", "allowed"]);
  assert.deepEqual(["src/b/1.ts", "src/secret/k"].map((p) => kind(mission("ui", null), p)), ["allowed", "forbidden_zone"], "without a contract as before");
  assert.equal(kind(mission("ui", { tmvc_roots: ["src/secret/a"] }), "src/secret/a/k"), "forbidden_zone", "a contract opens nothing");
  for (const unknown of ["nobody", "constructor", "toString", "__proto__"]) assert.equal(kind(mission(unknown, { tmvc_roots: ["src/a"] }), "src/a/1.ts"), "outside_tmvc", `a skill the manifest does not know: ${unknown}`);
  assert.match(evaluateScope({ manifest, mission: narrow, repoRelPath: "src/b/1.ts" }).message ?? "", /skill ui and the mission's contract/);
  assert.deepEqual(["src::a::run", "src::b::run"].map((id) => kernel.evaluateFunctionScope(manifest, narrow, id).ok), [true, false]);
});

test("kernel: ci asks for the answers, and a gate passes only with exit 0, no findings and its success text (MSN-0517)", async () => {
  const { Effect, KernelLive } = kernel;
  const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), "og-kernel-ci-"));
  writeMiniGantryRepo(repoRoot, ROOT);
  gitInitCommit(repoRoot, "[MSN-0999] legislate mission", PLANNER_EMAIL);
  const missionRelPath = ".gitagent/missions/m.yaml";
  const verdict = (options: kernel.VerifyOptions) =>
    withPlannerEnv(() => Effect.runPromise(kernel.verifyMissionEffect({ repoRoot, missionRelPath, options }).pipe(Effect.provide(KernelLive))));
  const { manifest, mission } = await Effect.runPromise(kernel.loadGovernanceBundleEffect(repoRoot, missionRelPath).pipe(Effect.provide(KernelLive)));
  for (const options of [{ ci: true }, { ci: true, requireInterrogation: false }]) {
    const built = await withPlannerEnv(() => Effect.runPromise(kernel.buildVerifyResultPayloadEffect(repoRoot, manifest, mission, options).pipe(Effect.provide(KernelLive))));
    for (const p of [await verdict(options), built]) assert.deepEqual([p.status, p.phase], ["failed", "interrogation"], JSON.stringify(p));
  }
  const gate = (exitCode: number | null, log: string): kernel.GateExecAdapter => (_command, ctx) =>
    Effect.sync(() => (fs.writeFileSync(ctx.gateLogPath, log), { exitCode, adapter_id: "remote", findings: [] }));
  const text = mission.gate?.successSubstring ?? "";
  assert.notEqual(text, "", "the fixture's gate names a success text");
  assert.equal((await verdict({ gateExecAdapter: gate(0, text) })).status, "passed");
  for (const [exit, log] of [[1, text], [null, text], [0, "nothing"]] as const) {
    const p = await verdict({ gateExecAdapter: gate(exit, log) });
    assert.deepEqual([p.status, p.phase], ["failed", "gate"], `${String(exit)} ${log}`);
  }
});

test("evaluateScope: inside tmvc allowed", () => {
  const manifest: Manifest = {
    schema_version: "0.5.0",
    skills: {
      gantry: {
        desc: "test",
        trust_threshold: "Tier-2",
        tmvc_roots: ["src/cli/"],
        forbidden_zones: [".gitagent/foreman/"],
        gate_commands: ["npm test"],
      },
    },
    path_risks: {},
    risk_keywords: [],
    perimeter_protected: [],
  };
  const mission = {
    skillKey: "gantry",
    msnId: "MSN-0154",
    gateCommand: "npm test",
    rawPath: ".gitagent/missions/t.yaml",
    traceRows: [],
  } as unknown as ParsedMission;
  const result = evaluateScope({
    manifest,
    mission,
    repoRelPath: "src/cli/kernel.ts",
  });
  assert.equal(result.ok, true);
  assert.equal(result.kind, "allowed");
});

test("isPromoteClassFunctionId detects promote patterns", () => {
  assert.equal(isPromoteClassFunctionId("demo::promote"), true);
  assert.equal(isPromoteClassFunctionId("git::push"), true);
  assert.equal(isPromoteClassFunctionId("math::add"), false);
});
