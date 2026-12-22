import { runTest } from "#core/testing/run-test.js";
import { runBridgeSync } from "#core/run-bridge.js";
import { bridgePlatform } from "#git/bridge-platform.js";
import test from "node:test";
import { runBridgePromise } from "#core/run-bridge.js";
import { PlatformLive } from "#git/platform.js";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execSync, spawnSync } from "node:child_process";
import { contractSha256 } from "#missions/contract/contract-hash.js";
import { agentErrorAbsolutePath } from "#missions/error-payloads.js";
import { getRepoRoot } from "./test-git.js";
import { GXT_ERROR } from "#core/error-codes.js";
import { loadManifestEffect } from "#missions/manifest.js";
import { resolvedRuntimeEnvToJsonPayload, resolveRuntimeEnv } from "#missions/runtime-env.js";
import { runRuntimeExec } from "#missions/runtime-exec.js";
import { evaluateStagedTmvcGuard } from "#missions/staged-tmvc-guard.js";
import type { MissionContract } from "#core/contract-types.js";
import { copyMissionSchema, writeManifest } from "./test-fixtures.js";

const MISSION_REL = ".gitagent/missions/runtime.yaml";

function scaffold(contract: MissionContract, files: Record<string, string> = {}): string {
  const ogRoot = getRepoRoot();
  const dest = fs.mkdtempSync(path.join(os.tmpdir(), "og-contract-runtime-"));
  copyMissionSchema(path.join(ogRoot, ".gitagent", "planner"), path.join(dest, ".gitagent", "planner"));
  writeManifest(dest, { ui: { trust_threshold: "Tier-1", tmvc_roots: ["src/"], forbidden_zones: [".gitagent/foreman/"] } });
  fs.mkdirSync(path.join(dest, ".gitagent", "missions"), { recursive: true });
  const lines = Object.entries(contract).map(([k, v]) =>
    Array.isArray(v) ? `  ${k}:\n${v.map((x) => `    - ${x}`).join("\n")}` : `  ${k}: ${String(v)}`,
  );
  fs.writeFileSync(
    path.join(dest, MISSION_REL),
    `msn_id: MSN-0952
skill_key: ui
gate_command: echo OK
gate_success_substring: OK
trace_rows: []
contract:
${lines.join("\n")}
contract_sha256: "${contractSha256(contract)}"
`,
    "utf8",
  );
  for (const [rel, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dest, rel)), { recursive: true });
    fs.writeFileSync(path.join(dest, rel), body, "utf8");
  }
  return dest;
}

test("runtime env: effective scope narrows GANTRY_TMVC_ROOTS_ABSOLUTE and exports GANTRY_ALLOWED_IMPORTS/GANTRY_BANNED_IMPORTS", async () => {
  const dest = scaffold({
    tmvc_roots: ["src/ui/"],
    forbidden_zones: ["src/db/"],
    allowed_imports: ["react", "zod"],
    banned_imports: ["prisma"],
  });
  const r = runBridgeSync(resolveRuntimeEnv({ root: dest, manifest: await runTest(loadManifestEffect(dest), PlatformLive) }, MISSION_REL), bridgePlatform());
  assert.deepEqual(r.scope.tmvcRoots, ["src/ui/"]);
  assert.deepEqual(r.scope.forbiddenZones, [".gitagent/foreman/", "src/db/"]);
  const payload = resolvedRuntimeEnvToJsonPayload(r);
  assert.equal(payload.GANTRY_TMVC_ROOTS_ABSOLUTE, path.join(dest, "src", "ui"));
  assert.equal(payload.GANTRY_TMVC_ROOTS, "src/ui/");
  assert.ok(payload.GANTRY_FORBIDDEN_ZONES!.includes(path.join(dest, "src", "db")));
  assert.equal(payload.GANTRY_ALLOWED_IMPORTS, "react\nzod");
  assert.equal(payload.GANTRY_BANNED_IMPORTS, "prisma");
});

test("runtime env: GANTRY_TMVC_ROOTS joins repo-relative roots with spaces", async () => {
  const dest = scaffold({ tmvc_roots: ["src/ui/", "src/cli/"] });
  const payload = resolvedRuntimeEnvToJsonPayload(
    runBridgeSync(resolveRuntimeEnv({ root: dest, manifest: await runTest(loadManifestEffect(dest), PlatformLive) }, MISSION_REL), bridgePlatform()),
  );
  assert.equal(payload.GANTRY_TMVC_ROOTS, "src/cli/ src/ui/");
  assert.equal(payload.GANTRY_TMVC_ROOTS.includes("\n"), false);
  assert.equal(payload.GANTRY_TMVC_ROOTS.includes(dest), false);
});

test("runtime env: contract widening beyond skill roots fails GXT_CONTRACT_SCOPE_ESCAPE", async () => {
  const dest = scaffold({ tmvc_roots: ["infra/"] });
  await assert.rejects(
    async () => runBridgeSync(resolveRuntimeEnv({ root: dest, manifest: await runTest(loadManifestEffect(dest), PlatformLive) }, MISSION_REL), bridgePlatform()),
    new RegExp(GXT_ERROR.CONTRACT_SCOPE_ESCAPE),
  );
});

test("runtime exec: worker introducing a banned import ends the flight as contract_violation (exit 3)", async () => {
  const dest = scaffold({ tmvc_roots: ["src/ui/"], banned_imports: ["prisma"] }, { "src/ui/a.ts": "export const a = 1;\n" });
  const result = await runBridgePromise(runRuntimeExec(
    { root: dest, manifest: await runTest(loadManifestEffect(dest), PlatformLive) },
    {
      mission: MISSION_REL,
      workerCommand: [
        "node",
        "-e",
        `require('fs').writeFileSync('src/ui/a.ts', 'import { PrismaClient } from "prisma/client";\\nexport const a = 1;\\n')`,
      ],
      streamOutput: false,
    },
  ), PlatformLive);
  assert.equal(result.status, "contract_violation");
  assert.equal(result.exitCode, 3);
  assert.equal(result.contractViolations.length, 1);
  assert.equal(result.contractViolations[0]!.kind, "banned");
  const log = fs.readFileSync(path.join(dest, "EXECUTOR_LOG.md"), "utf8");
  assert.match(log, /"type":"contract_scan"/);
  const err = JSON.parse(fs.readFileSync(agentErrorAbsolutePath(dest), "utf8")) as { status: string; contract_violations?: unknown[] };
  assert.equal(err.status, "contract_violation");
  assert.equal(err.contract_violations?.length, 1);
});

test("runtime exec: clean worker under a contract succeeds", async () => {
  const dest = scaffold({ tmvc_roots: ["src/ui/"], banned_imports: ["prisma"] }, { "src/ui/a.ts": `import z from "zod";\n` });
  const result = await runBridgePromise(runRuntimeExec(
    { root: dest, manifest: await runTest(loadManifestEffect(dest), PlatformLive) },
    { mission: MISSION_REL, workerCommand: ["node", "-e", "process.exit(0)"], streamOutput: false },
  ), PlatformLive);
  assert.equal(result.status, "success");
  assert.deepEqual(result.contractViolations, []);
});

test("staged tmvc guard: uses contract-narrowed scope when provided", async () => {
  const dest = scaffold({ tmvc_roots: ["src/ui/"], forbidden_zones: ["src/db/"] }, {
    "src/ui/ok.ts": "export {};\n",
    "src/other/out.ts": "export {};\n",
    "src/db/x.ts": "export {};\n",
  });
  execSync("git init -q && git add -A", { cwd: dest, stdio: "pipe" });
  const manifest = await runTest(loadManifestEffect(dest), PlatformLive);
  const resolved = runBridgeSync(resolveRuntimeEnv({ root: dest, manifest }, MISSION_REL), bridgePlatform());
  const withScope = runBridgeSync(evaluateStagedTmvcGuard({ repoRoot: dest, manifest, skillKey: "ui", scope: resolved.scope }), bridgePlatform());
  const kinds = new Map(withScope.violations.map((v) => [v.path, v.classification]));
  assert.equal(kinds.get("src/other/out.ts"), "outside_tmvc");
  assert.equal(kinds.get("src/db/x.ts"), "forbidden_zone");
  assert.equal(kinds.has("src/ui/ok.ts"), false);
  const skillOnly = runBridgeSync(evaluateStagedTmvcGuard({ repoRoot: dest, manifest, skillKey: "ui" }), bridgePlatform());
  assert.equal(skillOnly.violations.some((v) => v.path === "src/other/out.ts"), false);
});

test("staged tmvc guard: a skill without roots judges the contract roots it prints (RULES §4)", async () => {
  const dest = scaffold({ tmvc_roots: ["docs/CHANGELOG.md", "src/ui/"] }, {
    "docs/CHANGELOG.md": "# x\n",
    "src/ui/ok.ts": "export {};\n",
    "src/other/out.ts": "export {};\n",
  });
  writeManifest(dest, { ui: { trust_threshold: "Tier-3", tmvc_roots: [], forbidden_zones: [".gitagent/foreman/"] } });
  execSync("git init -q && git add -A", { cwd: dest, stdio: "pipe" });
  const manifest = await runTest(loadManifestEffect(dest), PlatformLive);
  const resolved = runBridgeSync(resolveRuntimeEnv({ root: dest, manifest }, MISSION_REL), bridgePlatform());
  const guard = runBridgeSync(evaluateStagedTmvcGuard({ repoRoot: dest, manifest, skillKey: "ui", scope: resolved.scope }), bridgePlatform());
  assert.deepEqual(guard.tmvcRoots, ["docs/CHANGELOG.md", "src/ui/"]);
  const kinds = new Map(guard.violations.map((v) => [v.path, v.classification]));
  assert.equal(kinds.has("docs/CHANGELOG.md"), false);
  assert.equal(kinds.has("src/ui/ok.ts"), false);
  assert.equal(kinds.get("src/other/out.ts"), "outside_tmvc");
  // Without a mission an empty skill area still denies every path.
  const skillOnly = runBridgeSync(evaluateStagedTmvcGuard({ repoRoot: dest, manifest, skillKey: "ui" }), bridgePlatform());
  assert.equal(new Map(skillOnly.violations.map((v) => [v.path, v.classification])).get("docs/CHANGELOG.md"), "outside_tmvc");
});

test("gantry contract check: JSON report lists scope and violations, exit 1 on violation", () => {
  const ogRoot = getRepoRoot();
  const dest = scaffold({ tmvc_roots: ["src/ui/"], banned_imports: ["prisma"] }, {
    "src/ui/a.ts": `import p from "prisma";\n`,
  });
  execSync("git init -q", { cwd: dest, stdio: "pipe" });
  const cli = path.join(ogRoot, "dist/cli/index.js");
  const r = spawnSync("node", [cli, "contract", "check", "--mission", MISSION_REL, "--json"], { cwd: dest, encoding: "utf8" });
  assert.equal(r.status, 1, r.stderr);
  const json = JSON.parse(r.stdout) as { ok: boolean; scope: { tmvc_roots: string[] }; violations: Array<{ code: string }> };
  assert.equal(json.ok, false);
  assert.deepEqual(json.scope.tmvc_roots, ["src/ui/"]);
  assert.equal(json.violations[0]?.code, GXT_ERROR.CONTRACT_IMPORT_BANNED);

  const only = spawnSync("node", [cli, "contract", "check", "--mission", MISSION_REL, "--file", "src/ui/none.ts", "--json"], {
    cwd: dest,
    encoding: "utf8",
  });
  assert.equal(only.status, 0, only.stderr);
});
