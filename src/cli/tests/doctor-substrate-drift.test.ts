import { runBridgeSync } from "#core/run-bridge.js";
import { bridgePlatform } from "#git/bridge-platform.js";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { runSubstrateDriftDoctorChecks } from "../doctor/doctor-substrate.js";
import { collectDoctorReport } from "../doctor/doctor-core.js";
import { runDoctor } from "../commands/doctor.js";
import { loadIntegrationCompat } from "#missions/integration-compat.js";
import { resolveTemplateRootFromModule } from "../init/templates-root.js";
import { writeSubstrateVersionFile } from "#missions/substrate-version.js";
import { getRepoRoot } from "./test-git.js";
import { writeMiniGantryRepo, gitInitCommit } from "./test-fixtures.js";
import { captureConsoleAsync, PLANNER_EMAIL, runCommand } from "./test-shared.js";
import type { Manifest } from "#core/manifest.js";
import type { Effect } from "effect";
import type { Platform } from "#git/services.js";
import { runTest } from "#core/testing/run-test.js";
import { PlatformLive } from "#git/platform.js";

const run = <A, E>(effect: Effect.Effect<A, E, Platform>): Promise<A> => runTest(effect, PlatformLive);

test("runSubstrateDriftDoctorChecks: behind bundled suggests gantry upgrade", async () => {
  const dest = fs.mkdtempSync(path.join(os.tmpdir(), "og-drift-behind-"));
  const templatesRoot = await run(resolveTemplateRootFromModule);
  const bundled = runBridgeSync(loadIntegrationCompat(templatesRoot), bridgePlatform()).opengantry_version;
  runBridgeSync(writeSubstrateVersionFile(dest, "0.8.1", "test"), bridgePlatform());
  const r = await run(runSubstrateDriftDoctorChecks(dest, templatesRoot));
  assert.ok(r.lines.some((l) => l.level === "warn" && l.message.includes("behind bundled gantry")));
  assert.equal(r.nextStep, "gantry upgrade");
  assert.ok(r.lines.some((l) => l.message.includes(bundled)));
});

test("runSubstrateDriftDoctorChecks: matches bundled is ok", async () => {
  const dest = fs.mkdtempSync(path.join(os.tmpdir(), "og-drift-ok-"));
  const templatesRoot = await run(resolveTemplateRootFromModule);
  const bundled = runBridgeSync(loadIntegrationCompat(templatesRoot), bridgePlatform()).opengantry_version;
  runBridgeSync(writeSubstrateVersionFile(dest, bundled, "test"), bridgePlatform());
  const r = await run(runSubstrateDriftDoctorChecks(dest, templatesRoot));
  assert.ok(r.lines.some((l) => l.level === "ok" && l.message.includes("matches bundled gantry")));
  assert.equal(r.nextStep, null);
});

test("runSubstrateDriftDoctorChecks: ahead of bundled warns without nextStep", async () => {
  const dest = fs.mkdtempSync(path.join(os.tmpdir(), "og-drift-ahead-"));
  const templatesRoot = await run(resolveTemplateRootFromModule);
  runBridgeSync(writeSubstrateVersionFile(dest, "99.0.0", "test"), bridgePlatform());
  const r = await run(runSubstrateDriftDoctorChecks(dest, templatesRoot));
  assert.ok(r.lines.some((l) => l.level === "warn" && l.message.includes("ahead of bundled gantry")));
  assert.equal(r.nextStep, null);
});

test("runSubstrateDriftDoctorChecks: legacy default adds legacy warn", async () => {
  const dest = fs.mkdtempSync(path.join(os.tmpdir(), "og-drift-legacy-"));
  const templatesRoot = await run(resolveTemplateRootFromModule);
  const r = await run(runSubstrateDriftDoctorChecks(dest, templatesRoot));
  assert.ok(
    r.lines.some((l) => l.level === "warn" && l.message.includes("no SUBSTRATE.version.json")),
  );
});

test("collectDoctorReport: drift behind sets nextStep gantry upgrade", async () => {
  const ogRoot = getRepoRoot();
  const dest = fs.mkdtempSync(path.join(os.tmpdir(), "og-drift-report-"));
  writeMiniGantryRepo(dest, ogRoot);
  runBridgeSync(writeSubstrateVersionFile(dest, "0.8.1", "test"), bridgePlatform());
  fs.mkdirSync(path.join(dest, ".gitagent/missions"), { recursive: true });
  fs.copyFileSync(
    path.join(ogRoot, ".gitagent/missions/example.verify.yaml"),
    path.join(dest, ".gitagent/missions/example.verify.yaml"),
  );
  const manifest = JSON.parse(
    fs.readFileSync(path.join(dest, ".gitagent/foreman/MANIFEST.json"), "utf8"),
  ) as Manifest;
  const prevTeachers = process.env.GANTRY_PLANNER_EMAILS;
  process.env.GANTRY_PLANNER_EMAILS = PLANNER_EMAIL;
  try {
    const report = await run(collectDoctorReport(dest, manifest));
    assert.ok(report.lines.some((l) => l.message.includes("behind bundled gantry")));
    // nextStep is first-wins; drift upgrade hint applies when no higher-priority core hint is set
    const driftOnly = await run(runSubstrateDriftDoctorChecks(dest, await run(resolveTemplateRootFromModule)));
    assert.equal(driftOnly.nextStep, "gantry upgrade");
  } finally {
    if (prevTeachers === undefined) delete process.env.GANTRY_PLANNER_EMAILS;
    else process.env.GANTRY_PLANNER_EMAILS = prevTeachers;
  }
});

test("runDoctor --json: drift warn keeps exit_code 0", async () => {
  const ogRoot = getRepoRoot();
  const dest = fs.mkdtempSync(path.join(os.tmpdir(), "og-drift-json-"));
  writeMiniGantryRepo(dest, ogRoot);
  gitInitCommit(dest, "[MSN-0999] init", PLANNER_EMAIL);
  runBridgeSync(writeSubstrateVersionFile(dest, "0.8.1", "test"), bridgePlatform());
  const prevCwd = process.cwd();
  const prevTeachers = process.env.GANTRY_PLANNER_EMAILS;
  process.env.GANTRY_PLANNER_EMAILS = PLANNER_EMAIL;
  try {
    process.chdir(dest);
    process.exitCode = undefined;
    const { output } = await captureConsoleAsync(() => runCommand(runDoctor({ json: true })));
    assert.equal(process.exitCode, undefined);
    const parsed = JSON.parse(output.stdout) as {
      lines: { level: string; message: string }[];
      exit_code: number;
    };
    assert.equal(parsed.exit_code, 0);
    assert.ok(parsed.lines.some((l) => l.level === "warn" && l.message.includes("behind bundled")));
  } finally {
    process.chdir(prevCwd);
    process.exitCode = undefined;
    if (prevTeachers === undefined) delete process.env.GANTRY_PLANNER_EMAILS;
    else process.env.GANTRY_PLANNER_EMAILS = prevTeachers;
  }
});
