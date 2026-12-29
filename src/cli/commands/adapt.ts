import { Effect } from "effect";
import { FsService } from "#git/services.js";
import path from "node:path";
import { writeTextInPlace } from "../output/files.js";
import { GXT_ERROR } from "#core/error-codes.js";
import { refusal } from "#core/refusal.js";
import { adaptPlan } from "#verify/plan-adapters.js";
import { type CommandEffect, emitCliJson, runCommandEffect } from "../output/command-boundary.js";

export interface AdaptCliOptions {
  from: string;
  step?: string;
  allowNew: string[];
  check: string[];
  out?: string;
  json?: boolean;
}


/** `gantry adapt --from <format> <plan>`: a plan from another framework to a verify.yaml and a cage scope (ADR-0059). */
export const runAdaptCommand = (plan: string, opts: AdaptCliOptions): CommandEffect =>
  runCommandEffect(
    { json: opts.json },
    Effect.gen(function* () {
      const fs = yield* FsService;
      // eslint-disable-next-line no-restricted-syntax -- refusal-ok: the read failure is refused here with its own code
      const text = yield* Effect.mapError(fs.readText(plan), (e) => refusal(GXT_ERROR.ADAPT_PLAN_INVALID, `adapt: cannot read plan ${plan}: ${e.message}`, { exitCode: 2 }));
      const adapted = yield* adaptPlan(text, { from: opts.from, source: plan, step: opts.step ?? null, allowNew: opts.allowNew, checks: opts.check });
      const cageFlags = [...adapted.cageAllowOnly.flatMap((g) => ["--allow-only", g]), ...adapted.cageAllowNew.flatMap((d) => ["--allow-new", d])];
      if (opts.out) {
        yield* fs.makeDirectory(path.dirname(path.resolve(opts.out)));
        yield* writeTextInPlace(opts.out, adapted.verifyYaml);
      }
      if (opts.json) {
        emitCliJson({ from: opts.from, plan, step: adapted.scope.step, files: adapted.scope.files, verify_yaml: adapted.verifyYaml, cage_args: cageFlags });
        return;
      }
      if (!opts.out) process.stdout.write(adapted.verifyYaml);
      console.error(`adapt: ${String(adapted.scope.files.length)} file(s) from ${plan}${adapted.scope.step ? ` step ${adapted.scope.step}` : ""}${opts.out ? `; wrote ${opts.out}` : ""}`);
      console.error(`adapt: cage scope: gantry cage ${cageFlags.join(" ")} -- <agent>`);
    }),
  );
