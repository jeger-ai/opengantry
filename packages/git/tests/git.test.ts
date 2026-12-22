import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { Effect } from "effect";
import { runTest } from "#core/testing/run-test.js";
import { GIT_REPO_LOCATION_ENV, withoutGitRepoEnv } from "../src/git-env.js";
import { PlatformLive } from "../src/platform.js";
import { GitService } from "../src/services.js";

function tempRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "og-git-pkg-"));
  for (const args of [["init", "-q"], ["config", "user.email", "t@example.test"], ["config", "user.name", "t"], ["config", "commit.gpgsign", "false"]]) {
    const r = spawnSync("git", ["-C", dir, ...args], { encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
  }
  fs.writeFileSync(path.join(dir, "a.txt"), "a\n");
  spawnSync("git", ["-C", dir, "add", "-A"], { encoding: "utf8" });
  spawnSync("git", ["-C", dir, "commit", "-q", "-m", "init"], { encoding: "utf8" });
  return dir;
}

test("withoutGitRepoEnv strips every repository-location variable and nothing else", () => {
  const env = { PATH: "/bin", GIT_DIR: "/x/.git", GIT_WORK_TREE: "/x", GIT_CONFIG_COUNT: "1" };
  const out = withoutGitRepoEnv(env);
  for (const k of GIT_REPO_LOCATION_ENV) assert.equal(k in out, false);
  assert.equal(out.PATH, "/bin");
  assert.equal(out.GIT_CONFIG_COUNT, "1");
});

test("GitService.blobAt: a path git would not list as written is an error, never \"absent\" (MSN-0389 review)", async () => {
  const dir = tempRepo();
  const blobAt = (rel: string) => runTest(Effect.flatMap(Effect.service(GitService), (g) => g.blobAt(dir, "HEAD", rel)), PlatformLive);
  assert.equal(await blobAt("a.txt"), "a\n");
  for (const rel of ["./a.txt", "a.txt/", "./", "", "/a.txt", "x//a.txt", "x/../a.txt"]) {
    await assert.rejects(blobAt(rel), (e: { _tag?: string }) => e._tag === "GitFailed" || e._tag === "GitBroken", JSON.stringify(rel));
  }
  assert.equal(await blobAt("missing.txt"), null);
});
