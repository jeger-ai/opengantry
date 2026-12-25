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
