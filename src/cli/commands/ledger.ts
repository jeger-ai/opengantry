import { Effect } from "effect";
import { loadWorkspaceEffect } from "#missions/workspace.js";
import { LEDGER_REF } from "#core/constants.js";
import { FsService } from "#git/services.js";
import { gitRun } from "#missions/git-io.js";
import { appendLedgerEntry } from "#missions/ledger/ledger-append.js";
import type { ReceiptLedgerPayload } from "#plane/ledger-entry.js";
import { exportLedgerJson, exportSoc2Pack, readExportEnvelope } from "#plane/ledger-export.js";
import { runRecordDigest } from "#core/run-record.js";
import { verifyLedgerChain } from "#plane/ledger-chain.js";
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

/** The chain's entries; a broken chain says so and exits 1, for it lists and exports less than it held. */
const chainOf = (root: string) =>
  Effect.map(verifyLedgerChain(root), ({ ok, errors, entries }) => {
    if (ok) return { status: "ok", entries };
    setExitCode(EXIT_CODE.FAILURE);
    for (const e of errors) logError(`gantry ledger: ${e}`);
    return { status: "fail", errors, entries };
  });

export const runLedgerList = (opts: { json?: boolean }): CommandEffect =>
  runCommandEffect(
    { json: opts.json },
    Effect.gen(function* () {
      const { root } = yield* loadWorkspaceEffect();
      const { entries, ...broken } = yield* chainOf(root);
      return {
        json: { ...broken, entries },
        human: entries.map((e) => `${e.issued_at} ${e.entry_kind} ${e.msn_id}`),
      };
    }),
  );

export const runLedgerExport = (opts: { format?: string; out?: string; json?: boolean }): CommandEffect =>
  runCommandEffect(
    { json: opts.json },
    Effect.gen(function* () {
      const { root } = yield* loadWorkspaceEffect();
      const out = opts.out?.trim() || ".gitagent/history/ledger-export";
      const dest = yield* opts.format === "soc2-pack" ? exportSoc2Pack(root, out) : exportLedgerJson(root, out);
      const { entries: _entries, ...status } = yield* chainOf(root);
      return { json: { ...status, out: dest }, human: `gantry ledger export: ${dest}` };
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
