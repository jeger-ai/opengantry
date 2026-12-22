import test from "node:test";
import assert from "node:assert/strict";
import {
  GXT_ERROR,
  mapGitProofCodeToGxt,
} from "#core/error-codes.js";

test("mapGitProofCodeToGxt: known git-proof codes map to MISSION_UNSTAMPED", () => {
  assert.equal(mapGitProofCodeToGxt("NO_MSN_COMMITS"), GXT_ERROR.MISSION_UNSTAMPED);
  assert.equal(mapGitProofCodeToGxt("MISSION_NO_GATE"), GXT_ERROR.MISSION_UNSTAMPED);
});

test("mapGitProofCodeToGxt: all git-proof codes are known", () => {
  const codes = [
    "MISSION_MISSING_MSN",
    "PLANNER_IDENTITY_UNCONFIGURED",
    "NO_MSN_COMMITS",
    "NO_PLANNER_MSN_COMMIT",
    "MISSION_FILE_NOT_MODIFIED_BY_PLANNER",
    "MISSION_OUTSIDE_MISSIONS_DIR",
    "MISSION_NO_GATE",
    "PLANNER_STAMP_UNSIGNED",
  ];
  for (const code of codes) {
    if (code === "PLANNER_STAMP_UNSIGNED") {
      assert.equal(mapGitProofCodeToGxt(code), GXT_ERROR.PLANNER_STAMP_UNSIGNED);
    } else {
      assert.equal(mapGitProofCodeToGxt(code), GXT_ERROR.MISSION_UNSTAMPED);
    }
  }
});
