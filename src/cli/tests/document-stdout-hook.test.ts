import test from "node:test";
import assert from "node:assert/strict";
import { Effect } from "effect";
import { logInfo } from "../output/cli-io.js";
import { runCommandEffect, withCommandReporter } from "../output/command-boundary.js";
import { currentReporter, resetReporter, type ReporterArgv } from "../output/reporter.js";
import { captureConsoleAsync } from "./test-shared.js";

/** A command body in the run's reporter and the command boundary, as effect-cli/command.ts `handle` runs it. */
const run = (argv: ReporterArgv, body: () => void) =>
  captureConsoleAsync(() => Effect.runPromise(withCommandReporter(argv, runCommandEffect({ json: argv.json }, Effect.sync(body)))));
const speak = (): void => logInfo("hello");

test("document stdout hook: sequential --json then human does not leak", async () => {
  resetReporter();
  const first = await run({ json: true }, speak);
  assert.match(first.output.stderr, /hello/);
  assert.equal(first.output.stdout.trim(), "");
  assert.equal(currentReporter().structured, false);

  const second = await run({}, speak);
  assert.match(second.output.stdout, /hello/);
  assert.doesNotMatch(second.output.stderr, /hello/);
  assert.equal(currentReporter().structured, false);
});

test("document stdout hook: a --json command that throws reports the envelope and leaves the human reporter", async () => {
  resetReporter();
  const exitCode = process.exitCode;
  const failed = await run({ json: true }, () => {
    throw new Error("boom");
  });
  process.exitCode = exitCode;
  assert.equal((JSON.parse(failed.output.stdout) as { message: string }).message, "boom");
  assert.equal(currentReporter().structured, false);
  assert.match((await run({}, speak)).output.stdout, /hello/);
});

test("document stdout hook: --format sarif diverts logInfo and the human reporter is back afterwards", async () => {
  resetReporter();
  const captured = await run({ format: "sarif" }, speak);
  assert.match(captured.output.stderr, /hello/);
  assert.equal(currentReporter().structured, false);
});
