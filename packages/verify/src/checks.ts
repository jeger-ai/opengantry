// MSN-0448 (#400 S3.2a): a contract check runs `sh -c` through ProcService and its seconds come from Clock. A run that
// broke (a signal, an overflow) is never judged (MSN-0389); a bad baseline refuses with its GXT_VERIFY_* code, exit 2.
import { Clock, Effect } from "effect";
import { GXT_ERROR } from "#core/error-codes.js";
import { EXIT_CODE } from "#core/exit-codes.js";
import { type RefusalOf, refusal } from "#core/refusal.js";
import { withoutGitRepoEnv } from "#git/git-env.js";
import { ProcService } from "#git/services.js";
import type { VerifyCheck } from "./contract.js";

export type VerifyMode = "full" | "worktree" | "quick";

/** One check's verdict in the result: digest-only, never the command's output. */
export interface VerifyCheckResult {
  name: string;
  expect: VerifyCheck["expect"];
  exit: number | null;
  seconds: number | null;
  ok: boolean;
  reason: string;
  skipped?: string;
  failures?: string[];
  new_failures?: string[];
}

/** Failures a check already had at the base, by check name (`--baseline`). */
export type VerifyBaselineFailures = Record<string, { failures: string[]; exit: number | null }>;

export interface CheckRun {
  result: VerifyCheckResult;
  /** Combined output, for the human summary on stderr only. */
  output: string;
}

const MAX_BUFFER = 512 * 1024 * 1024;

function commandFor(check: VerifyCheck, mode: VerifyMode): { command: string } | { skipped: string } {
  if (!check.heavy) return { command: check.run };
  if (mode === "quick") return { skipped: "heavy: --quick leaves it to the full run" };
  if (mode === "worktree") return check.quickRun ? { command: check.quickRun } : { skipped: "heavy: no quick_run; the full run checks it" };
  return { command: check.run };
}

/** Names of failing tests in `output`: group 1 of each `failures` match, else the match; sorted and unique. */
function failuresIn(pattern: string | null, output: string): string[] {
  if (!pattern) return [];
  const re = new RegExp(pattern, "gm");
  return [...new Set([...output.matchAll(re)].map((m) => (m[1] ?? m[0]).trim()).filter(Boolean))].sort();
}

function judge(check: VerifyCheck, exit: number, stdout: string, output: string, known: VerifyBaselineFailures[string] | undefined): Omit<VerifyCheckResult, "name" | "expect" | "exit" | "seconds"> {
  if (check.expect === "empty") {
    const ok = stdout.trim() === "" && (exit === 0 || exit === 1);
    return { ok, reason: ok ? "prints nothing" : exit > 1 ? `exit ${String(exit)}` : "prints something" };
  }
  if (exit === 0) return { ok: true, reason: "exit 0" };
  const found = failuresIn(check.failures, output);
  if (known && found.length > 0) {
    const fresh = found.filter((f) => !known.failures.includes(f));
    // Test runners use a higher code for worse trouble (a crash, a broken setup), and mocha for more failures.
    if (fresh.length === 0 && known.exit !== null && exit > known.exit) return { ok: false, reason: `exit ${String(exit)}, and only exit ${String(known.exit)} is in the baseline` };
    return fresh.length > 0
      ? { ok: false, reason: `${String(fresh.length)} failure(s) beyond the baseline`, new_failures: fresh }
      : { ok: true, reason: `only the ${String(found.length)} failure(s) the baseline lists` };
  }
  return { ok: false, reason: `exit ${String(exit)}`, ...(found.length > 0 ? { failures: found } : {}) };
}

/** Run one check with `sh -c` at the repository root and judge it. */
export function runVerifyCheck(root: string, check: VerifyCheck, mode: VerifyMode, baseline: VerifyBaselineFailures | null): Effect.Effect<CheckRun, never, ProcService> {
  const picked = commandFor(check, mode);
  if ("skipped" in picked) {
    return Effect.succeed({ result: { name: check.name, expect: check.expect, exit: null, seconds: null, ok: true, reason: "skipped", skipped: picked.skipped }, output: "" });
  }
  return Effect.gen(function* () {
    const started = yield* Clock.currentTimeMillis;
    const proc = yield* ProcService;
    // eslint-disable-next-line no-restricted-syntax -- refusal-ok: ProcBroken is a service failure, not a refusal; a broken run is the unjudged failing verdict, as in 4.x
    const run = yield* Effect.result(proc.run("sh", ["-c", picked.command], { cwd: root, env: withoutGitRepoEnv(), maxBuffer: MAX_BUFFER, group: "on-interrupt" }));
    const seconds = Math.round(((yield* Clock.currentTimeMillis) - started) / 1000);
    if (run._tag === "Failure") {
      // Never judge cut output (MSN-0389): a signal or an unread stream is a failure whatever the check expects.
      const broken = run.failure;
      const reason = broken.signal ? `killed by ${broken.signal}; output not complete` : `output not read: ${broken.message}`;
      return { result: { name: check.name, expect: check.expect, exit: -1, seconds, ok: false, reason }, output: `${broken.stderr}\n${broken.message}` };
    }
    const decode = (b: Uint8Array) => Buffer.from(b.buffer, b.byteOffset, b.byteLength).toString("utf8");
    const stdout = decode(run.success.stdout);
    const output = `${stdout}${decode(run.success.stderr)}`;
    const exit = run.success.status;
    return { result: { name: check.name, expect: check.expect, exit, seconds, ...judge(check, exit, stdout, output, baseline?.[check.name]) }, output };
  });
}

type BaselineRefusal = RefusalOf<typeof GXT_ERROR.VERIFY_BASELINE_INVALID> | RefusalOf<typeof GXT_ERROR.VERIFY_BASELINE_STALE>;

const baselineError = (code: typeof GXT_ERROR.VERIFY_BASELINE_INVALID | typeof GXT_ERROR.VERIFY_BASELINE_STALE, message: string): BaselineRefusal =>
  refusal(code, `verify: baseline ${message}`, { hint: "Run --baseline again at the base for this contract.", exitCode: EXIT_CODE.USAGE });

/**
 * A baseline (`opengantry.verify-baseline.v1` with `contract_sha256`, or `gate_sha256` for a JSON gate contract) must
 * name the sha256 of the contract in force; a baseline for another contract is refused. */
export function parseVerifyBaseline(text: string, file: string, contractSha256: string): Effect.Effect<VerifyBaselineFailures, BaselineRefusal> {
  type Raw = { checks?: Record<string, { failures?: unknown; exit?: unknown } | null>; contract_sha256?: unknown; gate_sha256?: unknown };
  return Effect.try({
    try: () => JSON.parse(text) as Raw,
    catch: (err) => baselineError(GXT_ERROR.VERIFY_BASELINE_INVALID, `${file} is not valid JSON: ${err instanceof Error ? err.message : String(err)}`),
  }).pipe(
    Effect.flatMap((raw) => {
      if (raw === null || typeof raw !== "object") return Effect.fail(baselineError(GXT_ERROR.VERIFY_BASELINE_INVALID, `${file} is not a JSON object`));
      const forSha = raw.contract_sha256 ?? raw.gate_sha256;
      if (forSha !== contractSha256) {
        return Effect.fail(baselineError(GXT_ERROR.VERIFY_BASELINE_STALE, `${file} was written for another version of the contract (sha256 ${String(forSha).slice(0, 12)})`));
      }
      const out: VerifyBaselineFailures = {};
      for (const [name, entry] of Object.entries(raw.checks ?? {})) {
        out[name] = { failures: Array.isArray(entry?.failures) ? entry.failures.filter((f): f is string => typeof f === "string") : [], exit: typeof entry?.exit === "number" ? entry.exit : null };
      }
      return Effect.succeed(out);
    }),
  );
}

export function outputTail(output: string, count = 30): string {
  return output.trimEnd().split("\n").slice(-count).join("\n");
}
