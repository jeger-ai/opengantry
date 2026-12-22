import { runTest } from "#core/testing/run-test.js";
import { PlatformLive } from "#git/platform.js";
import { runBridgeSync } from "#core/run-bridge.js";
import { bridgePlatform } from "#git/bridge-platform.js";
import { parseStrictYaml } from "#core/strict-yaml.js";
import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import fs from "node:fs";
import os from "node:os";
import { execSync, spawnSync } from "node:child_process";
import { getRepoRoot } from "./test-git.js";
import { loadManifestEffect } from "#missions/manifest.js";
import { checkSkillManifestSync } from "#missions/skill-sync.js";
import { runInit } from "../commands/init.js";
import { runCommand } from "./test-shared.js";

test("skill sync: manifest keys match skills/*.md", async () => {
  const root = getRepoRoot();
  const m = await runTest(loadManifestEffect(root), PlatformLive);
  const s = runBridgeSync(checkSkillManifestSync(root, m), bridgePlatform());
  assert.equal(s.ok, true, s.errors.join("\n"));
});


test("init: preserves mutable files and fails on managed conflicts", async () => {
  const dest = fs.mkdtempSync(path.join(os.tmpdir(), "og-init-conflict-"));
  execSync("git init", { cwd: dest, stdio: "pipe" });
  fs.mkdirSync(path.join(dest, ".gitagent", "foreman"), { recursive: true });
  fs.mkdirSync(path.join(dest, "scripts"), { recursive: true });
  fs.writeFileSync(path.join(dest, ".gitagent", "foreman", "MANIFEST.json"), '{"schema_version":"custom"}\n', "utf8");
  fs.writeFileSync(path.join(dest, "scripts", "gxt-runtime-env.sh"), "#!/usr/bin/env bash\necho custom\n", "utf8");

  const prevCwd = process.cwd();
  process.chdir(dest);
  try {
    process.exitCode = undefined;
    await runCommand(runInit());
    assert.equal(process.exitCode, 2);
    assert.match(
      fs.readFileSync(path.join(dest, ".gitagent", "foreman", "MANIFEST.json"), "utf8"),
      /custom/,
    );
    assert.match(
      fs.readFileSync(path.join(dest, "scripts", "gxt-runtime-env.sh"), "utf8"),
      /custom/,
    );
  } finally {
    process.chdir(prevCwd);
    process.exitCode = undefined;
  }
});

test("init --force: overwrites only managed files", async () => {
  const dest = fs.mkdtempSync(path.join(os.tmpdir(), "og-init-force-"));
  execSync("git init", { cwd: dest, stdio: "pipe" });
  fs.mkdirSync(path.join(dest, ".gitagent", "foreman"), { recursive: true });
  fs.mkdirSync(path.join(dest, "scripts"), { recursive: true });
  fs.writeFileSync(path.join(dest, ".gitagent", "foreman", "MANIFEST.json"), '{"schema_version":"custom"}\n', "utf8");
  fs.writeFileSync(path.join(dest, "scripts", "gxt-runtime-env.sh"), "#!/usr/bin/env bash\necho custom\n", "utf8");
  fs.writeFileSync(path.join(dest, "scripts", "neighbor.sh"), "#!/usr/bin/env bash\necho keep\n", "utf8");

  const prevCwd = process.cwd();
  process.chdir(dest);
  try {
    process.exitCode = undefined;
    await runCommand(runInit({ force: true }));
    assert.equal(process.exitCode, undefined);
    assert.match(
      fs.readFileSync(path.join(dest, ".gitagent", "foreman", "MANIFEST.json"), "utf8"),
      /custom/,
    );
    assert.match(
      fs.readFileSync(path.join(dest, "scripts", "gxt-runtime-env.sh"), "utf8"),
      /gxt-runtime-env/,
    );
    assert.match(fs.readFileSync(path.join(dest, "scripts", "neighbor.sh"), "utf8"), /keep/);
    assert.equal(fs.existsSync(path.join(dest, ".gitagent", "missions", "README.md")), true);
    assert.equal(fs.existsSync(path.join(dest, ".gitagent", "foreman", "SUBSTRATE.version.json")), true);
    const prettierignore = fs.readFileSync(path.join(dest, ".prettierignore"), "utf8");
    assert.match(prettierignore, /^EXECUTOR_LOG\.md$/m);
  } finally {
    process.chdir(prevCwd);
    process.exitCode = undefined;
  }
});

test("distribution: packed gantry init works outside workspace", () => {
  const ogRoot = getRepoRoot();
  const pack = spawnSync("npm", ["pack", "--json"], { cwd: ogRoot, encoding: "utf8" });
  assert.equal(pack.status, 0, (pack.stderr || "") + (pack.stdout || ""));

  const out = JSON.parse(pack.stdout || "[]") as Array<{ filename?: string }>;
  const tarName = out[0]?.filename;
  assert.ok(tarName, "npm pack did not return a tar filename");
  const tarAbs = path.join(ogRoot, tarName!);

  const extractDir = fs.mkdtempSync(path.join(os.tmpdir(), "og-pack-extract-"));
  const targetRepo = fs.mkdtempSync(path.join(os.tmpdir(), "og-pack-target-"));
  try {
    const untar = spawnSync("tar", ["-xzf", tarAbs, "-C", extractDir], { encoding: "utf8" });
    assert.equal(untar.status, 0, (untar.stderr || "") + (untar.stdout || ""));
    execSync("git init", { cwd: targetRepo, stdio: "pipe" });

    const pkgDir = path.join(extractDir, "package");
    const pkgNodeModules = path.join(pkgDir, "node_modules");
    fs.mkdirSync(pkgNodeModules, { recursive: true });
    fs.cpSync(path.join(ogRoot, "node_modules", "yaml"), path.join(pkgNodeModules, "yaml"), {
      recursive: true,
    });
    // The git helpers run over GitService (MSN-0418), so the packed CLI also needs effect and its platform package.
    for (const dep of ["zod", "yaml", "effect", "@effect/platform-node-shared"]) {
      const src = path.join(ogRoot, "node_modules", dep);
      if (fs.existsSync(src)) {
        fs.cpSync(src, path.join(pkgNodeModules, dep), { recursive: true });
      }
    }

    const cli = path.join(pkgDir, "dist", "cli", "index.js");
    const run = spawnSync(process.execPath, [cli, "init"], { cwd: targetRepo, encoding: "utf8" });
    assert.equal(run.status, 0, (run.stderr || "") + (run.stdout || ""));
    assert.equal(fs.existsSync(path.join(targetRepo, ".gitagent", "foreman", "MANIFEST.yaml")), true);
    assert.equal(fs.existsSync(path.join(targetRepo, ".gitagent", "ARCHITECTURE.pointer.yaml")), true);
    const pointer = parseStrictYaml(
      fs.readFileSync(path.join(targetRepo, ".gitagent", "ARCHITECTURE.pointer.yaml"), "utf8"),
    ) as { kind?: string };
    assert.equal(pointer.kind, "unset");
    assert.equal(fs.existsSync(path.join(targetRepo, ".gitagent", "missions", "README.md")), true);
    assert.equal(fs.existsSync(path.join(targetRepo, ".github", "workflows", "gxt-validate.yml")), true);
    assert.equal(fs.existsSync(path.join(targetRepo, "scripts", "gxt-runtime-env.sh")), true);
    assert.equal(fs.existsSync(path.join(targetRepo, "scripts", "validate-gxt.sh")), false);
  } finally {
    if (fs.existsSync(tarAbs)) fs.rmSync(tarAbs, { force: true });
    fs.rmSync(extractDir, { recursive: true, force: true });
    fs.rmSync(targetRepo, { recursive: true, force: true });
  }
});
