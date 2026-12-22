/**
 * MSN-0496 (#400): scripts/validate-mcp-dogfood.sh takes a mission through the MCP tools from draft to pin. Only
 * `npm run validate` ran it, so a change that broke it (MSN-0488) went unnoticed until the publish of 5.0.0-next.2.
 */
import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { gitChildEnv } from "#git/git-env.js";
import { getRepoRoot } from "./test-git.js";

test("the MCP dogfood script takes a mission from draft to pin", () => {
  // The script commits in a temporary repository: no signing key is needed there, whatever the user's git config says.
  const env = { ...gitChildEnv(), GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "commit.gpgsign", GIT_CONFIG_VALUE_0: "false" };
  const r = spawnSync("bash", [path.join(getRepoRoot(), "scripts", "validate-mcp-dogfood.sh")], { cwd: getRepoRoot(), encoding: "utf8", env });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^OK: MCP dogfood flow passed$/m);
});
