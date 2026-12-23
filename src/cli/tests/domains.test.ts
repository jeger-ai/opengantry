import { runTest } from "#core/testing/run-test.js";
import { PlatformLive } from "#git/platform.js";
import type { Effect } from "effect";
import type { Platform } from "#git/services.js";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { domainSpec, walkDomainFiles } from "#missions/arch/domains.js";
import {
  checkArchBoundariesForFiles,
  validateTargetArchitecture,
} from "#missions/arch/target-architecture.js";
import YAML from "yaml";

const sync = async <A, E>(effect: Effect.Effect<A, E, Platform>): Promise<A> => runTest(effect, PlatformLive);

describe("domains", () => {
  it("code and content are built in; unknown domains are refused", async () => {
    assert.equal((await sync(domainSpec("code"))).importRules, true);
    assert.equal((await sync(domainSpec(" Content "))).importRules, false);
    await assert.rejects(async () => sync(domainSpec("video")), /unknown domain: video/);
  });

  it("walkDomainFiles matches extensions and skips dot and build directories", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "gxt-domain-walk-"));
    for (const rel of ["content/a.md", "content/B.MD", "content/c.ts", "node_modules/x.md", ".cache/y.md"]) {
      fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
      fs.writeFileSync(path.join(root, rel), "x\n", "utf8");
    }
    const rels = (await sync(walkDomainFiles(root, (await sync(domainSpec("content"))).extensions))).map((f) => path.relative(root, f));
    assert.deepEqual(rels, ["content/B.MD", "content/a.md"]);
  });

  it("content perimeter forbid_pattern and require_pattern are deterministic", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "gxt-perimeter-content-"));
    const contentDir = path.join(root, "content");
    fs.mkdirSync(contentDir, { recursive: true });
    fs.writeFileSync(
      path.join(contentDir, "good.md"),
      "# Good\nBrand color #1A2B3C\nFDA disclaimer here.\n",
      "utf8",
    );
    fs.writeFileSync(
      path.join(contentDir, "bad.md"),
      "# Bad\nCures cancer instantly.\nBrand #FF0000\n",
      "utf8",
    );
    const spec = await sync(validateTargetArchitecture(
      YAML.parse(`schema_version: "0.3.0"
domain: content
scan_roots:
  - content
layers:
  - id: content
    globs:
      - content/**
rules:
  - id: forbid-cure-claim
    from_layer: content
    applies_to:
      - content/**
    forbid_pattern: "(?i)cures cancer"
  - id: require-fda
    from_layer: content
    applies_to:
      - content/**
    require_pattern: "FDA"
`),
    ));
    const files = [path.join(contentDir, "good.md"), path.join(contentDir, "bad.md")];
    const result = await sync(checkArchBoundariesForFiles(spec, root, files));
    assert.equal(result.ok, false);
    assert.ok(result.violations.some((v) => v.rule_id === "forbid-cure-claim"));
    assert.ok(result.violations.some((v) => v.rule_id === "require-fda"));
  });
});
