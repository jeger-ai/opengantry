import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
// The tools run through callGxtTool, the decode-and-dispatch path the MCP server's tools/call uses (MSN-0441, L4).
import { Effect } from "effect";
import { PlatformLive } from "../dist/packages/git/src/platform.js";
import { callGxtTool } from "../dist/cli/mcp/mcp-tools-register.js";

/** One tool call, as an MCP client makes it; its JSON result, or an error for an isError result. */
async function tool(name, args) {
  const r = await Effect.runPromise(Effect.provide(callGxtTool(name, args), PlatformLive));
  if (r.isError) throw new Error(`${name}: ${r.content[0].text}`);
  return JSON.parse(r.content[0].text);
}

const dest = process.env.GXT_DOGFOOD_TMP;
if (!dest) throw new Error("GXT_DOGFOOD_TMP unset");
process.chdir(dest);

const draft = await tool("gxt_draft_legislation", {
  title: "Dogfood gantry MCP flow",
  msn_id: "MSN-0301",
  skill_key: "gantry",
  gate_command: "npm test",
  gate_success_substring: "pass",
  interrogation: [],
  contract: { tmvc_roots: ["src/cli/"] },
});
if (draft.status !== "awaiting_human_approval") throw new Error(`draft failed: ${JSON.stringify(draft)}`);

const before = fs.readdirSync(path.join(dest, ".gitagent", "missions"));
if (before.length !== 0) throw new Error("draft wrote files");

const executed = await tool("gxt_execute_legislation", { draft_token: draft.draft_token });
if (executed.status !== "pending_signature") throw new Error(`execute failed: ${JSON.stringify(executed)}`);
const written = fs.readFileSync(path.join(dest, executed.mission_file_path), "utf8");
if (!/^contract:/m.test(written) || !/^contract_sha256: [0-9a-f]{64}$/m.test(written)) {
  throw new Error("dogfood wrote mission without contract/contract_sha256 (v2 false positive)");
}

const missing = await tool("gxt_check_signature", { mission_file_path: executed.mission_file_path });
if (missing.status !== "signature_missing") throw new Error("expected missing signature");

const addResult = spawnSync("git", ["add", "--", executed.mission_file_path], {
  cwd: dest,
  stdio: "inherit",
});
if (addResult.status !== 0) throw new Error("git add failed");

const commitResult = spawnSync("git", ["commit", "-m", executed.commit_message], {
  cwd: dest,
  stdio: "inherit",
});
if (commitResult.status !== 0) throw new Error("git commit failed");

const valid = await tool("gxt_check_signature", { mission_file_path: executed.mission_file_path });
if (valid.status !== "signature_valid") throw new Error("expected valid signature");

const pinned = await tool("gxt_pin_mission", { mission_file_path: executed.mission_file_path });
if (pinned.status !== "pinned") throw new Error("pin failed");

const env = await tool("gxt_runtime_env", { mission_file_path: executed.mission_file_path });
if (env.status !== "ok") throw new Error(`runtime env failed: ${JSON.stringify(env)}`);

const doctor = await tool("gxt_doctor", {});
if (doctor.status === "error") throw new Error(`doctor failed: ${JSON.stringify(doctor)}`);
if (!Array.isArray(doctor.lines)) throw new Error("doctor lines missing");

console.log("OK: MCP dogfood flow passed");
