// MSN-0477 (#400 S5.3): the verify and legislate flag mapping, moved out of the commander program so the effect/cli
// commands and the tests share it without loading commander.
import fs from "node:fs";
import { EXIT_CODE } from "#core/exit-codes.js";
import type { InterrogationRow } from "#core/interrogation.js";
import { isGantryUserError, errorMessage } from "#core/user-error.js";
import { logError, readStdinIfEmpty, setExitCode } from "../output/cli-io.js";
import { currentReporter } from "../output/reporter.js";
import { runLegislate } from "./legislate.js";
import { runLegislateFromIntent, type FromIntentOptions } from "./legislate-from-intent.js";
import type { VerifyOptions } from "./verify-options.js";

/** Commander-parsed legislate flags: --path is `path`; the intent text is a positional argument. */
export type LegislateCliOptions = Omit<FromIntentOptions, "intent"> & { path?: string[]; interrogationFile?: string };

export function mapLegislateCommanderOptions(options: LegislateCliOptions, intent: string): FromIntentOptions {
  const file = options.interrogationFile?.trim();
  const interrogation = file ? { source: "operator_file" as const, rows: JSON.parse(fs.readFileSync(file, "utf8")) as InterrogationRow[] } : undefined;
  return { ...options, intent, paths: options.path ?? [], interrogation };
}

/** Commander-parsed verify flags; the renamed and coerced ones are mapped by verifyOptionsFromCli. */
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
  throw new Error(`gantry verify: --format must be text, json, sarif, or junit (got ${raw})`);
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

export async function runLegislateCli(intentParts: string[], options: LegislateCliOptions): Promise<void> {
  const text = await intentText(intentParts, "legislate");
  if (!text) return;
  const mapped = mapLegislateCommanderOptions(options, text);
  try {
    const result = options.fromIntent === true || options.contractFile?.trim() ? await runLegislateFromIntent(mapped) : runLegislate(mapped);
    if (!result.ok) setExitCode(result.exitCode);
  } catch (thrown) {
    const e = thrown;
    logError(isGantryUserError(e) ? e.message : errorMessage(e));
    setExitCode(isGantryUserError(e) ? e.exitCode : 2);
  }
}
