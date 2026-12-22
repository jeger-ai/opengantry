import { runTest } from "#core/testing/run-test.js";
import { PlatformLive } from "#git/platform.js";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { getRepoRoot } from "./test-git.js";
import { upgradeEligibleAssets } from "#missions/upgrade/upgrade-plan-catalog.js";
import { loadInitAssetCatalog, templatePathForAsset } from "#missions/init/init-asset-catalog.js";

const DOGFOOD_PARITY_EXEMPT = new Set([
  ".cursor/rules/opengantry-gxt-substrate.mdc",
  // 4.0.1: the shipped workflows install the CLI from npm; this repository's CI builds from source (ci-template-adopter.test.ts).
  ".github/workflows/gxt-validate.yml",
  ".github/workflows/gxt-attest-ingest.yml",
]);

test("template parity: managed_strict root assets match templates/", async () => {
  const repoRoot = getRepoRoot();
  const templatesRoot = path.join(repoRoot, "templates");
  const mismatches: string[] = [];

  for (const asset of upgradeEligibleAssets([...await runTest(loadInitAssetCatalog(templatesRoot), PlatformLive)])) {
    if (DOGFOOD_PARITY_EXEMPT.has(asset.targetPath)) continue;
    const targetAbs = path.join(repoRoot, asset.targetPath.split("/").join(path.sep));
    const templateRel = templatePathForAsset(asset);
    const templateAbs = path.join(templatesRoot, templateRel);
    if (!fs.existsSync(targetAbs) || !fs.existsSync(templateAbs)) {
      mismatches.push(`${asset.targetPath} vs templates/${templateRel}`);
      continue;
    }
    const norm = (s: string) => s.replace(/\r\n/g, "\n");
    if (norm(fs.readFileSync(targetAbs, "utf8")) !== norm(fs.readFileSync(templateAbs, "utf8"))) {
      mismatches.push(`${asset.targetPath} vs templates/${templateRel}`);
    }
  }

  if (mismatches.length > 0) {
    assert.fail(`template parity mismatches (${mismatches.length}): ${mismatches.slice(0, 5).join(", ")}`);
  }
});
