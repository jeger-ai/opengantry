// MSN-0450 (#400 S3.2c): verifyFactoryCandidate on Effect over GitService. Input that does not decode refuses
// GXT_VERIFY_INPUT_INVALID (VerifyInputRefusal, exit 2); a git read that fails refuses GXT_VERIFY_GIT_FAILED.
import { Effect, Schema } from "effect";
import { GXT_ERROR } from "#core/error-codes.js";
import { EXIT_CODE } from "#core/exit-codes.js";
import { type RefusalOf, refusal } from "#core/refusal.js";
import { isRunnerConfig } from "#core/runner-config.js";
import { GitService } from "#git/services.js";
import { type DiffRefusal, gitText } from "./diff.js";
import { verifyInput, type VerifyInput } from "./factory-input.js";

/** Factory input that does not decode against verifyInput. */
export type VerifyInputRefusal = RefusalOf<typeof GXT_ERROR.VERIFY_INPUT_INVALID>;

type Factory<A> = Effect.Effect<A, DiffRefusal, GitService>;

function git(root: string, ...args: string[]): Factory<string> {
  return gitText(root, args);
}

function matches(path: string, roots: string[]): boolean {
  return roots.some(root => path === root || path.startsWith(root + "/"));
}

function blob(root: string, oid: string): Factory<Buffer> {
  const failed = (stderr: string) => refusal(GXT_ERROR.VERIFY_GIT_FAILED, `Cannot read factory assertion blob ${oid}: ${stderr}`, { exitCode: EXIT_CODE.USAGE });
  return Effect.flatMap(Effect.service(GitService), (g) => g.runBytes(root, ["cat-file", "blob", oid])).pipe(
    // eslint-disable-next-line no-restricted-syntax -- refusal-ok: a broken read is the failed read GXT_VERIFY_GIT_FAILED reports, as the thrown Error did in 4.x
    Effect.catchTag("GitBroken", (e) => Effect.fail(failed(e.message))),
    Effect.flatMap((r) => (r.ok ? Effect.succeed(Buffer.from(r.stdout.buffer, r.stdout.byteOffset, r.stdout.byteLength)) : Effect.fail(failed(r.stderr)))),
  );
}

function approvedLiteral(root: string, input: VerifyInput, path: string, before: string, after: string): Factory<boolean> {
  return Effect.gen(function* () {
    for (const a of input.amendments) {
      if ("kind" in a || a.record !== input.job.record || a.path !== path || a.baseBlob !== before) continue;
      const bytes = yield* blob(root, before);
      const original = bytes.toString("utf8");
      if (!bytes.equals(Buffer.from(original, "utf8"))) continue;
      const old = JSON.stringify(a.oldLiteral);
      if (!original.startsWith(old, a.offset)) continue;
      const expected = original.slice(0, a.offset) + JSON.stringify(a.newLiteral) + original.slice(a.offset + old.length);
      if ((yield* blob(root, after)).equals(Buffer.from(expected, "utf8"))) return true;
    }
    return false;
  });
}

function checkHandoff(input: VerifyInput, report: (code: string, subject: string) => void) {
  const { job, authorization, candidate, policy } = input;
  for (const key of Object.keys(job) as (keyof typeof job)[]) {
    if (job[key] !== authorization[key]) report("authorization_mismatch", key);
  }
  if (job.base !== policy.base) report("policy_mismatch", policy.base);
  if (candidate !== input.inventory.candidate) report("stale_inventory", input.inventory.candidate);
  for (const path of input.inventory.dirty) report("dirty_handoff", path);
  const testGates = new Set(authorization.testGates ?? []);
  for (const gate of authorization.gates) {
    const receipts = input.evidence.filter(e => e.gate === gate && e.candidate === candidate && e.record === job.record);
    const receipt = receipts.length === 1 && receipts[0]?.passed ? receipts[0] : undefined;
    if (receipt === undefined || (testGates.has(gate) && (receipt.report === undefined || receipt.report.failed > 0))) report("gate_unsatisfied", gate);
    else if (receipt.report !== undefined && testGates.has(gate)) checkTestCounts(input, gate, receipt.report.executed, report);
  }
}

/** Rules R1 and R2 for one test gate (spec v5.4 C2, ADR-0065). */
function checkTestCounts(input: VerifyInput, gate: string, executed: number, report: (code: string, subject: string) => void) {
  if (executed === 0) report("gate_no_tests", gate);
  const base = (input.baseEvidence ?? []).filter(e => e.gate === gate && e.candidate === input.policy.base);
  if (base.length !== 1) return report("test_count_unknown", gate);
  if (executed >= base[0]!.report.executed) return;
  const floor = input.amendments.some(a => "kind" in a && a.record === input.job.record && a.gate === gate && a.floor <= executed);
  if (!floor) report("test_count_drop", gate);
}

/** Untrusted factory input, decoded strictly: an unknown key refuses, as the strict zod objects of 4.x did. */
export const decodeVerifyInput = (raw: unknown): Effect.Effect<VerifyInput, VerifyInputRefusal> =>
  Schema.decodeUnknownEffect(verifyInput)(raw, { onExcessProperty: "error" }).pipe(
    Effect.map((input) => input as VerifyInput),
    // eslint-disable-next-line no-restricted-syntax -- refusal-ok: input that does not decode is the GXT_VERIFY_INPUT_INVALID refusal (owner decision, MSN-0450)
    Effect.mapError((e) => refusal(GXT_ERROR.VERIFY_INPUT_INVALID, `verify input: ${e.message}`, { exitCode: EXIT_CODE.USAGE })),
  );

/** Called by a trusted runner with a fresh object store and authenticated input. Errors block merge. */
export function verifyFactoryCandidate(
  root: string,
  raw: unknown,
): Effect.Effect<{ candidate: string; eligible: boolean; findings: { code: string; subject: string }[] }, VerifyInputRefusal | DiffRefusal, GitService> {
  return Effect.gen(function* () {
    const input = yield* decodeVerifyInput(raw);
    const { job, authorization, candidate, policy } = input;
    const findings: { code: string; subject: string }[] = [];
    const report = (code: string, subject: string) => findings.push({ code, subject });
    checkHandoff(input, report);
    if ((yield* git(root, "merge-base", job.base, candidate)).trim() !== job.base) report("stale_base", job.base);
    const fields = (yield* git(root, "diff-tree", "-r", "--raw", "--no-abbrev", "--no-renames", "--no-commit-id", "-z", job.base, candidate)).split("\0");
    for (let i = 0; i < fields.length - 1; i += 2) {
      const path = fields[i + 1]!;
      const [before, after, oldBlob, newBlob] = fields[i]!.slice(1).split(" ");
      if (!authorization.allowed.includes(path)) report("undeclared", path);
      if (matches(path, policy.forbidden)) report("forbidden", path);
      if (matches(path, policy.tier3)) report("tier3_review", path);
      else if (matches(path, policy.tier2)) report("tier2_trace_review", path);
      // Runner config needs a human whatever the policy says (spec v5.4 C1); the policy's prefix lists are unchanged.
      if (isRunnerConfig(path)) report("runner_config", path);
      if (after === "120000" || after === "160000") report("restricted_entry", path);
      if ((after === "100755" || before === "100755" && after === "100644") &&
          before !== after && !policy.executableChanges.includes(path)) report("executable_change", path);
      if (matches(path, policy.protectedChecks) &&
          !(before === "100644" && before === after && (yield* approvedLiteral(root, input, path, oldBlob!, newBlob!)))) {
        report("protected_check", path);
      }
    }
    return { candidate, eligible: findings.length === 0, findings };
  });
}
