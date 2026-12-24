// MSN-0477 (#400 S5.3): the verify and legislate flag mapping, shared by the effect/cli commands and the tests.
import { Effect } from "effect";
import { type FsError, FsService } from "#git/services.js";
import { type CommandEffect, type CommandEnv, runCommandEffect, settled } from "../output/command-boundary.js";
import { EXIT_CODE } from "#core/exit-codes.js";
import type { InterrogationRow } from "#core/interrogation.js";
import { GXT_ERROR } from "#core/error-codes.js";
import { isRefusal, refusal, type Refusal } from "#core/refusal.js";
import { errorMessage } from "#core/user-error.js";
import { logError, readStdinIfEmpty, setExitCode } from "../output/cli-io.js";
import { currentReporter } from "../output/reporter.js";
import { type LegislateResult, runLegislate } from "./legislate.js";
import { runLegislateFromIntent, type FromIntentOptions } from "./legislate-from-intent.js";
import type { VerifyOptions } from "./verify-options.js";

/** Parsed legislate flags: --path is `path`; the intent text is a positional argument. */
export type LegislateCliOptions = Omit<FromIntentOptions, "intent"> & { path?: string[]; interrogationFile?: string };

export function mapLegislateCliOptions(options: LegislateCliOptions, intent: string): Effect.Effect<FromIntentOptions, FsError | Refusal, FsService> {
  const file = options.interrogationFile?.trim();
  const mapped = { ...options, intent, paths: options.path ?? [], interrogation: undefined };
  if (!file) return Effect.succeed(mapped);
  return Effect.flatMap(
    Effect.flatMap(Effect.service(FsService), (fs) => fs.readText(file)),
    (text) => {
      let rows: InterrogationRow[] | null = null;
      try {
        rows = JSON.parse(text) as InterrogationRow[];
      } catch {
        // the refusal below names the file
      }
      if (!Array.isArray(rows) || !rows.every((r) => typeof r?.finding_id === "string" && typeof r.operator_answer === "string")) {
        return Effect.fail(refusal(GXT_ERROR.INVALID_ARGUMENT, `legislate: --interrogation-file ${file} must hold a JSON list of answers, each with finding_id and operator_answer`, { exitCode: EXIT_CODE.USAGE }));
      }
      return Effect.succeed({ ...mapped, interrogation: { source: "operator_file" as const, rows } });
    },
  );
}

/** Parsed verify flags; the renamed and coerced ones are mapped by verifyOptionsFromCli. */
export type VerifyCliOptions = Omit<VerifyOptions, "format" | "scanDepth" | "audience"> & {
  format?: string;
  scanDepth?: string;
  reason?: string;
  commit?: string;
  nonInteractive?: boolean;
  export?: string;
};

function parseVerifyExportFormat(raw?: string): VerifyOptions["format"] {
  if (!raw?.trim()) return undefined;
  const v = raw.trim().toLowerCase();
  if (v === "text") return undefined;
  if (v === "json" || v === "sarif" || v === "junit") return v;
  throw refusal(GXT_ERROR.INVALID_ARGUMENT, `gantry verify: --format must be text, json, sarif, or junit (got ${raw})`, { exitCode: EXIT_CODE.USAGE });
}

export function verifyOptionsFromCli(opts: VerifyCliOptions): VerifyOptions {
  const scanDepth = Number.parseInt(opts.scanDepth ?? "", 10);
  return {
    ...opts,
    format: parseVerifyExportFormat(opts.format),
    scanDepth: scanDepth > 0 ? scanDepth : undefined,
    breakGlassReason: opts.reason,
    breakGlassCommit: opts.commit,
    fixNonInteractive: opts.nonInteractive,
    audience: currentReporter().audience,
    exportPath: opts.export,
    requireInterrogation: opts.requireInterrogation === true || opts.ci === true || process.env.GANTRY_REQUIRE_INTERROGATION === "1",
  };
}

/** The intent words, else stdin; a usage error when both are empty. */
export async function intentText(parts: string[], verb: string): Promise<string | undefined> {
  const text = await readStdinIfEmpty(parts.join(" ").trim());
  if (text) return text;
  logError(`${verb}: provide intent text or pipe stdin`);
  setExitCode(EXIT_CODE.USAGE);
  return undefined;
}

export const runLegislateCli = (intentParts: string[], options: LegislateCliOptions): CommandEffect =>
  runCommandEffect(
    {},
    Effect.gen(function* () {
      const text = yield* Effect.promise(() => intentText(intentParts, "legislate"));
      if (!text) return;
      const mapped = yield* mapLegislateCliOptions(options, text);
      const fromIntent = options.fromIntent === true || Boolean(options.contractFile?.trim());
      const r = yield* settled<LegislateResult, unknown, CommandEnv>(fromIntent ? runLegislateFromIntent(mapped) : runLegislate(mapped));
      if (!r.ok) {
        logError(isRefusal(r.error) ? r.error.message : errorMessage(r.error));
        setExitCode(isRefusal(r.error) ? r.error.exitCode : 2);
      } else if (!r.value.ok) setExitCode(r.value.exitCode);
    }),
  );
