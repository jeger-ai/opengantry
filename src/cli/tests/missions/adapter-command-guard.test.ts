import { runBridgeSync } from "#core/run-bridge.js";
import { bridgePlatform } from "#git/bridge-platform.js";
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { isRefusal } from "#core/refusal.js";
import { GXT_ERROR } from "#core/error-codes.js";
import {
  assertTypedAdapterSingleCommand,
  hasUnquotedShellCombinator,
  typedAdapterCommandError,
} from "#missions/mission/adapter-command-guard.js";

describe("hasUnquotedShellCombinator", () => {
  it("detects unquoted &&, ||, and ;", () => {
    assert.equal(hasUnquotedShellCombinator("npx tsc --noEmit && npm run lint:json"), true);
    assert.equal(hasUnquotedShellCombinator("npx tsc --noEmit || true"), true);
    assert.equal(hasUnquotedShellCombinator("cd src; npx tsc"), true);
  });

  it("detects unquoted line breaks but not continuations or trailing newlines", () => {
    assert.equal(hasUnquotedShellCombinator("npx tsc --noEmit\nnpm run lint:json"), true);
    assert.equal(hasUnquotedShellCombinator("npx tsc --noEmit\r\nnpm run lint:json"), true);
    assert.equal(hasUnquotedShellCombinator("npx tsc \\\n  --noEmit --pretty false"), false);
    assert.equal(hasUnquotedShellCombinator("npx tsc --noEmit --pretty false\n"), false);
    assert.equal(hasUnquotedShellCombinator("eslint --rule 'a\nb' --format json"), false);
    assert.equal(hasUnquotedShellCombinator("echo a \\; npx tsc"), false);
  });

  it("allows pipes, quoted combinators, and single commands", () => {
    assert.equal(hasUnquotedShellCombinator("eslint --format json | tee gate.json"), false);
    assert.equal(hasUnquotedShellCombinator("eslint --format json --rule 'a && b'"), false);
    assert.equal(hasUnquotedShellCombinator('eslint --format json --rule "a && b"'), false);
    assert.equal(hasUnquotedShellCombinator("npx tsc --noEmit --pretty false"), false);
    assert.equal(hasUnquotedShellCombinator("npm run lint:json"), false);
  });
});

describe("typedAdapterCommandError", () => {
  it("ignores generic (including concatenated gates)", () => {
    assert.equal(typedAdapterCommandError("generic", "npm run build && npm test"), null);
    assert.equal(typedAdapterCommandError(undefined, "npm run build && npm test"), null);
  });

  it("rejects tsc/eslint compound commands", () => {
    assert.match(typedAdapterCommandError("tsc", "cd src && npx tsc") ?? "", /GATE_ADAPTER_COMPOUND_COMMAND/);
    assert.match(typedAdapterCommandError("eslint", "npm run lint:json && echo ok") ?? "", /eslint/);
  });

  it("allows typed adapters with a pipe or quoted &&", () => {
    assert.equal(typedAdapterCommandError("eslint", "eslint --format json | tee out.json"), null);
    assert.equal(typedAdapterCommandError("tsc", "npx tsc --noEmit --pretty false"), null);
  });
});

describe("assertTypedAdapterSingleCommand", () => {
  it("refuses with GXT_GATE_ADAPTER_MISCONFIG (MSN-0458: a refusal, no longer the legacy GATE_ADAPTER_COMPOUND_COMMAND GantryUserError)", () => {
    try {
      runBridgeSync(assertTypedAdapterSingleCommand("tsc", "npx tsc && npm test"), bridgePlatform());
      assert.fail("expected throw");
    } catch (e) {
      assert.ok(isRefusal(e));
      assert.equal(e.gxtCode, GXT_ERROR.GATE_ADAPTER_MISCONFIG);
      assert.match(e.message, /GATE_ADAPTER_COMPOUND_COMMAND/);
    }
  });
});
