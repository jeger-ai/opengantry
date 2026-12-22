import test from "node:test";
import assert from "node:assert/strict";
import { GXT_ERROR } from "#core/error-codes.js";
import { refusal } from "#core/refusal.js";
import { reportUserFacingError } from "../output/errors.js";
import { captureConsole } from "./test-shared.js";

test("reportUserFacingError: a refusal prints its Fix hint without stack", () => {
  const prevExit = process.exitCode;
  try {
    const err = refusal(
      GXT_ERROR.MISSION_UNSTAMPED,
      "gantry verify: MISSION_NO_GATE — no gate",
      { hint: "add gate_command to mission", exitCode: 1 },
    );
    const { output } = captureConsole(() => {
      process.exitCode = undefined;
      reportUserFacingError(err);
    });
    const combined = output.stdout + output.stderr;
    assert.match(combined, /MISSION_NO_GATE/);
    assert.match(combined, /Fix: add gate_command/);
    assert.doesNotMatch(combined, /at reportUserFacingError/);
    assert.equal(process.exitCode, 1);
  } finally {
    process.exitCode = prevExit;
  }
});

test("reportUserFacingError: legacy git-proof message gets code-specific hint", () => {
  const prevExit = process.exitCode;
  try {
    const err = new Error(
      "gantry verify: git-proof: NO_MSN_COMMITS — No commits found starting with [MSN-0999].",
    );
    const { output } = captureConsole(() => {
      process.exitCode = undefined;
      reportUserFacingError(err);
    });
    const combined = output.stdout + output.stderr;
    assert.match(combined, /NO_MSN_COMMITS/);
    assert.match(combined, /Fix:/);
    assert.match(combined, /git commit -m "\[MSN-0999\]/);
    assert.doesNotMatch(combined, /at reportUserFacingError/);
  } finally {
    process.exitCode = prevExit;
  }
});

test("reportUserFacingError: plain Error has no stack unless GANTRY_DEBUG", () => {
  const prevExit = process.exitCode;
  const prevDebug = process.env.GANTRY_DEBUG;
  delete process.env.GANTRY_DEBUG;
  delete process.env.GANTRY_DEBUG;
  try {
    const err = new Error("unexpected internal");
    err.stack = "Error: unexpected internal\n    at fakeFn (fake.ts:1:1)";
    const { output } = captureConsole(() => reportUserFacingError(err));
    const combined = output.stdout + output.stderr;
    assert.match(combined, /unexpected internal/);
    assert.doesNotMatch(combined, /at fakeFn/);
  } finally {
    process.exitCode = prevExit;
    if (prevDebug === undefined) delete process.env.GANTRY_DEBUG;
    else process.env.GANTRY_DEBUG = prevDebug;
  }
});
