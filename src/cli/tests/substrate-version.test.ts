import { runTest } from "#core/testing/run-test.js";
import { PlatformLive } from "#git/platform.js";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import {
  alreadyCurrentMessage,
  compareSemver,
  readInstalledSubstrateVersion,
  writeSubstrateVersionFile,
  REL_SUBSTRATE_VERSION,
} from "#missions/substrate-version.js";

test("compareSemver: orders major.minor.patch", () => {
  assert.ok(compareSemver("0.8.1", "0.8.0") > 0);
  assert.ok(compareSemver("0.7.9", "0.8.1") < 0);
  assert.equal(compareSemver("1.0.0", "1.0.0"), 0);
});

test("compareSemver: prereleases by semver precedence, so upgrade moves next.1 to next.2 to 5.0.0 (MSN-0444)", () => {
  const ordered = ["4.1.1", "5.0.0-alpha", "5.0.0-next.1", "5.0.0-next.2", "5.0.0-next.10", "5.0.0-next.10.1", "5.0.0-rc.1", "5.0.0", "5.0.1-next.1"];
  for (let i = 0; i < ordered.length; i++) {
    for (let j = 0; j < ordered.length; j++) {
      assert.equal(Math.sign(compareSemver(ordered[i]!, ordered[j]!)), Math.sign(i - j), `${ordered[i]} vs ${ordered[j]}`);
    }
  }
  assert.equal(compareSemver("5.0.0-next.1", "5.0.0-next.1"), 0);
  assert.equal(compareSemver("5.0.0-next.1+build.7", "5.0.0-next.1"), 0, "build metadata does not count");
  assert.ok(compareSemver("5.0.0-1", "5.0.0-next") < 0, "a numeric identifier is below a word");
});

test("readInstalledSubstrateVersion: reads SUBSTRATE.version.json", async () => {
  const dest = fs.mkdtempSync(path.join(os.tmpdir(), "og-subv-"));
  await runTest(writeSubstrateVersionFile(dest, "0.8.1", "test"), PlatformLive);
  const r = await runTest(readInstalledSubstrateVersion(dest), PlatformLive);
  assert.equal(r.version, "0.8.1");
  assert.equal(r.source, "substrate_file");
});

test("readInstalledSubstrateVersion: legacy compat fallback", async () => {
  const dest = fs.mkdtempSync(path.join(os.tmpdir(), "og-subv-"));
  fs.mkdirSync(path.join(dest, "integrations"), { recursive: true });
  fs.writeFileSync(
    path.join(dest, "integrations/compatibility.json"),
    JSON.stringify({ opengantry_version: "0.7.0" }),
    "utf8",
  );
  const r = await runTest(readInstalledSubstrateVersion(dest), PlatformLive);
  assert.equal(r.version, "0.7.0");
  assert.equal(r.source, "legacy_compat");
});

test("readInstalledSubstrateVersion: legacy default 0.0.0", async () => {
  const dest = fs.mkdtempSync(path.join(os.tmpdir(), "og-subv-"));
  const r = await runTest(readInstalledSubstrateVersion(dest), PlatformLive);
  assert.equal(r.version, "0.0.0");
  assert.equal(r.source, "legacy_default");
});

test("alreadyCurrentMessage: includes npm install guidance", () => {
  const msg = alreadyCurrentMessage("0.8.1", "0.8.1", "@jeger-ai/opengantry");
  assert.match(msg, /npm install -g @jeger-ai\/opengantry@\d+, then again: gantry upgrade plan/);
  assert.match(msg, /gantry upgrade/);
});

test("writeSubstrateVersionFile: creates foreman path", async () => {
  const dest = fs.mkdtempSync(path.join(os.tmpdir(), "og-subv-"));
  await runTest(writeSubstrateVersionFile(dest, "0.8.1", "gantry upgrade --apply"), PlatformLive);
  const abs = path.join(dest, REL_SUBSTRATE_VERSION.split("/").join(path.sep));
  assert.ok(fs.existsSync(abs));
  const raw = JSON.parse(fs.readFileSync(abs, "utf8")) as { opengantry_version: string };
  assert.equal(raw.opengantry_version, "0.8.1");
});
