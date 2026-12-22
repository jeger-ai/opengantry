import { runTest } from "#core/testing/run-test.js";
import { PlatformLive } from "#git/platform.js";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { mergeGxtFragment } from "#missions/file-merge-gxt.js";

const HEADER =
  "# OpenGantry (gantry init) — keep EXECUTOR_LOG line numbers stable for trace mapping";

async function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "og-file-merge-"));
  try {
    await fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test("mergeGxtFragment: creates target and appends descriptive headerComment", async () => {
  await withTempDir(async (dir) => {
    const fragment = path.join(dir, "fragment.gxt");
    fs.writeFileSync(fragment, "EXECUTOR_LOG.md\n", "utf8");

    await runTest(mergeGxtFragment(dir, ".prettierignore", fragment, HEADER), PlatformLive);

    const written = fs.readFileSync(path.join(dir, ".prettierignore"), "utf8");
    assert.match(written, new RegExp(HEADER.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    assert.match(written, /^EXECUTOR_LOG\.md$/m);
  });
});

test("mergeGxtFragment: idempotent on second call", async () => {
  await withTempDir(async (dir) => {
    const fragment = path.join(dir, "fragment.gxt");
    fs.writeFileSync(fragment, "EXECUTOR_LOG.md\n", "utf8");

    await runTest(mergeGxtFragment(dir, ".prettierignore", fragment, HEADER), PlatformLive);
    const afterFirst = fs.readFileSync(path.join(dir, ".prettierignore"), "utf8");

    await runTest(mergeGxtFragment(dir, ".prettierignore", fragment, HEADER), PlatformLive);
    const afterSecond = fs.readFileSync(path.join(dir, ".prettierignore"), "utf8");

    assert.equal(afterSecond, afterFirst);
  });
});

test("mergeGxtFragment: preserves unrelated user lines", async () => {
  await withTempDir(async (dir) => {
    const target = path.join(dir, ".prettierignore");
    fs.writeFileSync(target, "dist/\n", "utf8");
    const fragment = path.join(dir, "fragment.gxt");
    fs.writeFileSync(fragment, "EXECUTOR_LOG.md\n", "utf8");

    await runTest(mergeGxtFragment(dir, ".prettierignore", fragment, HEADER), PlatformLive);

    const written = fs.readFileSync(target, "utf8");
    assert.match(written, /^dist\/$/m);
    assert.match(written, /^EXECUTOR_LOG\.md$/m);
  });
});

test("mergeGxtFragment: no-op when fragment missing", async () => {
  await withTempDir(async (dir) => {
    await runTest(mergeGxtFragment(dir, ".prettierignore", path.join(dir, "missing.gxt"), HEADER), PlatformLive);
    assert.equal(fs.existsSync(path.join(dir, ".prettierignore")), false);
  });
});

test("mergeGxtFragment: comment false-positive does not skip active rule", async () => {
  await withTempDir(async (dir) => {
    const target = path.join(dir, ".prettierignore");
    fs.writeFileSync(target, "# add EXECUTOR_LOG.md later\n", "utf8");
    const fragment = path.join(dir, "fragment.gxt");
    fs.writeFileSync(fragment, "EXECUTOR_LOG.md\n", "utf8");

    await runTest(mergeGxtFragment(dir, ".prettierignore", fragment, HEADER), PlatformLive);

    const written = fs.readFileSync(target, "utf8");
    assert.match(written, /^# add EXECUTOR_LOG\.md later$/m);
    assert.match(written, /^EXECUTOR_LOG\.md$/m);
  });
});
