import { runBridgeSync } from "#core/run-bridge.js";
import { bridgePlatform } from "#git/bridge-platform.js";
import fs from "node:fs";
import path from "node:path";
import { GXT_ERROR } from "#core/error-codes.js";
import { refusal } from "#core/refusal.js";
import { adaptPlan } from "#verify/plan-adapters.js";
import { emitCliJson, runUserCommand } from "../output/command-boundary.js";

export interface AdaptCliOptions {
  from: string;
  step?: string;
  allowNew: string[];
  check: string[];
  out?: string;
  json?: boolean;
}


/** `gantry adapt --from <format> <plan>`: a plan from another framework to a verify.yaml and a cage scope (ADR-0059). */
export function runAdaptCommand(plan: string, opts: AdaptCliOptions): void {
  runUserCommand({ json: opts.json }, () => {
    let text: string;
    try {
      text = fs.readFileSync(plan, "utf8");
    } catch (err) {
      throw refusal(GXT_ERROR.ADAPT_PLAN_INVALID, `adapt: cannot read plan ${plan}: ${err instanceof Error ? err.message : String(err)}`, { exitCode: 2 });
    }
    const adapted = runBridgeSync(adaptPlan(text, { from: opts.from, source: plan, step: opts.step ?? null, allowNew: opts.allowNew, checks: opts.check }), bridgePlatform());
    const cageFlags = adapted.cageAllowOnly.flatMap((g) => ["--allow-only", g]);
    if (opts.out) {
      fs.mkdirSync(path.dirname(path.resolve(opts.out)), { recursive: true });
      fs.writeFileSync(opts.out, adapted.verifyYaml);
    }
    if (opts.json) {
      emitCliJson({ from: opts.from, plan, step: adapted.scope.step, files: adapted.scope.files, verify_yaml: adapted.verifyYaml, cage_args: cageFlags });
      return;
    }
    if (!opts.out) process.stdout.write(adapted.verifyYaml);
    console.error(`adapt: ${String(adapted.scope.files.length)} file(s) from ${plan}${adapted.scope.step ? ` step ${adapted.scope.step}` : ""}${opts.out ? `; wrote ${opts.out}` : ""}`);
    console.error(`adapt: cage scope: gantry cage ${cageFlags.join(" ")} -- <agent>`);
  });
}
