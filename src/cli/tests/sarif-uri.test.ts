import { PlatformLive } from "#git/platform.js";
import { runTest } from "#core/testing/run-test.js";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { uriIsDirectory } from "../report/sarif-uri.js";

test("sarif-uri: trailing slash and stat both count as directories", async () => {
  const dest = fs.mkdtempSync(path.join(os.tmpdir(), "og-sarif-uri-"));
  fs.mkdirSync(path.join(dest, "src", "new-module"), { recursive: true });
  fs.writeFileSync(path.join(dest, "src", "file.ts"), "export {}\n");
  assert.equal(await runTest(uriIsDirectory("src/new-module/", dest), PlatformLive), true);
  assert.equal(await runTest(uriIsDirectory("src/new-module", dest), PlatformLive), true);
  assert.equal(await runTest(uriIsDirectory("src/file.ts", dest), PlatformLive), false);
  assert.equal(await runTest(uriIsDirectory("src/missing", dest), PlatformLive), false);
});
