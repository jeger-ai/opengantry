import { Effect } from "effect";
import { loadWorkspaceEffect } from "#missions/workspace.js";
import { LEDGER_REF } from "#core/constants.js";
import { FsService } from "#git/services.js";
import { gitRun } from "#missions/git-io.js";
import { appendLedgerEntry } from "#missions/ledger/ledger-append.js";
import type { ReceiptLedgerPayload } from "#plane/ledger-entry.js";
import { exportLedgerJson, exportSoc2Pack, readExportEnvelope } from "#plane/ledger-export.js";
import { runRecordDigest } from "#core/run-record.js";
import { type LedgerChainReport, verifyLedgerChain } from "#plane/ledger-chain.js";
import { parseMissionFile } from "#missions/mission/parser.js";
import { resolveMissionArgEffect } from "../flows/mission-arg.js";
import { EXIT_CODE } from "#core/exit-codes.js";
import { msnIdOrDefault } from "#core/mission-types.js";
import { logError, setExitCode } from "../output/cli-io.js";
import { type CommandEffect, runCommandEffect } from "../output/command-boundary.js";

export const runLedgerAppend = (opts: {
  fromEnvelope?: string;
  mission?: string;
  json?: boolean;
}): CommandEffect =>
  runCommandEffect(
    { json: opts.json },
    Effect.gen(function* () {
      const { root } = yield* loadWorkspaceEffect();
      let msnId = msnIdOrDefault(undefined);
      let payload: ReceiptLedgerPayload = { source: "manual", verify_status: "passed" };
      if (opts.mission) {
        const resolved = yield* resolveMissionArgEffect(root, opts.mission);
        const mission = yield* parseMissionFile(root, resolved.missionRel);
        msnId = msnIdOrDefault(mission);
      }
      if (opts.fromEnvelope) {
        const record = yield* readExportEnvelope(yield* (yield* FsService).readText(opts.fromEnvelope));
        msnId = record.msn_id;
        payload = { verify_status: "passed", run_record_sha256: runRecordDigest(record) };
      }
      const entry = yield* appendLedgerEntry(root, { kind: "receipt", msn_id: msnId, payload });
      return {
        json: { status: "ok", entry },
        human: `gantry ledger append: ${entry.entry_kind} ${entry.msn_id}`,
      };
    }),
  );

export const runLedgerVerify = (opts: { json?: boolean; requireSignatures?: boolean }): CommandEffect =>
  runCommandEffect(
    { json: opts.json },
    Effect.gen(function* () {
      const { root } = yield* loadWorkspaceEffect();
      const report = yield* verifyLedgerChain(root, LEDGER_REF, { requireSignatures: opts.requireSignatures === true });
      if (!report.ok) setExitCode(EXIT_CODE.FAILURE);
      return {
        json: report,
        human: [
          `gantry ledger verify: ${report.ok ? "ok" : "FAIL"} ${report.count} entries`,
          ...report.errors,
        ],
      };
    }),
  );

/** The status of a listed or exported chain; a broken one says so and exits 1, for it holds less than it should. */
function chainStatus({ ok, errors }: LedgerChainReport): { status: string; errors?: string[] } {
  if (ok) return { status: "ok" };
  setExitCode(EXIT_CODE.FAILURE);
  for (const e of errors) logError(`gantry ledger: ${e}`);
  return { status: "fail", errors };
}

export const runLedgerList = (opts: { json?: boolean }): CommandEffect =>
  runCommandEffect(
    { json: opts.json },
    Effect.gen(function* () {
      const { root } = yield* loadWorkspaceEffect();
      const report = yield* verifyLedgerChain(root);
      return {
        json: { ...chainStatus(report), entries: report.entries },
        human: report.entries.map((e) => `${e.issued_at} ${e.entry_kind} ${e.msn_id}`),
      };
    }),
  );

export const runLedgerExport = (opts: { format?: string; out?: string; json?: boolean }): CommandEffect =>
  runCommandEffect(
    { json: opts.json },
    Effect.gen(function* () {
      const { root } = yield* loadWorkspaceEffect();
      const out = opts.out?.trim() || ".gitagent/history/ledger-export";
      const exported = yield* opts.format === "soc2-pack" ? exportSoc2Pack(root, out) : exportLedgerJson(root, out);
      return { json: { ...chainStatus(exported.report), out: exported.out }, human: `gantry ledger export: ${exported.out}` };
    }),
  );

export const runLedgerPush = (opts: { json?: boolean }): CommandEffect =>
  runCommandEffect(
    { json: opts.json },
    Effect.gen(function* () {
      const { root } = yield* loadWorkspaceEffect();
      const r = yield* gitRun(root, ["push", "origin", LEDGER_REF]);
      if (!r.ok) setExitCode(EXIT_CODE.FAILURE);
      return {
        json: { status: r.ok ? "ok" : "error", stderr: r.stderr },
        human: r.ok ? `gantry ledger push: ${LEDGER_REF}` : `gantry ledger push: ${r.stderr}`,
      };
    }),
  );

export const runLedgerFetch = (opts: { json?: boolean }): CommandEffect =>
  runCommandEffect(
    { json: opts.json },
    Effect.gen(function* () {
      const { root } = yield* loadWorkspaceEffect();
      const r = yield* gitRun(root, ["fetch", "origin", `${LEDGER_REF}:${LEDGER_REF}`]);
      if (!r.ok) setExitCode(EXIT_CODE.FAILURE);
      return {
        json: { status: r.ok ? "ok" : "error", stderr: r.stderr },
        human: r.ok ? `gantry ledger fetch: ${LEDGER_REF}` : `gantry ledger fetch: ${r.stderr}`,
      };
    }),
  );
