// MSN-0446 (#400 S3.1a): the ledger and SOC 2 exports and the hub envelope, over FsService and GitService. A bad
// envelope refuses with GXT_INVALID_ARGUMENT.
import path from "node:path";
import { Effect } from "effect";
import { REL_RUNS_DIR } from "#core/constants.js";
import { GXT_ERROR } from "#core/error-codes.js";
import { EXIT_CODE } from "#core/exit-codes.js";
import { type RefusalOf, refusal } from "#core/refusal.js";
import { checksPassed, RUN_RECORD_SCHEMA, type RunRecord } from "#core/run-record.js";
import { canonicalReceiptUtf8, signReceiptMessageEffect, type ReceiptSignature } from "#git/receipt-signing.js";
import { type FsError, FsService, type GitService, type ProcService } from "#git/services.js";
import { type LedgerChainReport, verifyLedgerChain } from "./ledger-chain.js";

type BadInput = RefusalOf<typeof GXT_ERROR.INVALID_ARGUMENT>;
const json = (value: unknown): string => `${JSON.stringify(value, null, 2)}\n`;

export const SOC2_CONTROL_MAP = [
  { framework: "ISO 27001", control: "A.5.3", mapping: "Planner stamp + mission YAML + verify ledger entry" },
  { framework: "ISO 27001", control: "A.8.15", mapping: "refs/gxt/ledger + EXECUTOR_LOG.md quotes" },
  { framework: "ISO 27001", control: "A.8.28", mapping: "TMVC + policy floor (mandatory_gates, banned_imports)" },
  { framework: "ISO 42001", control: "AI boundaries", mapping: "Mission depends_on + interrogation record" },
  { framework: "SOC 2", control: "CC7", mapping: "Ledger chain verify + doctor ledger health" },
  { framework: "SOC 2", control: "CC8", mapping: "Planner git-proof + run records + receipt / verify_findings entries" },
] as const;

/** Where the export lies, and the chain report in it: the caller judges what it wrote. */
type Exported = { out: string; report: LedgerChainReport };

export function exportLedgerJson(root: string, outDir: string): Effect.Effect<Exported, FsError | BadInput, FsService | GitService> {
  return Effect.gen(function* () {
    const report = yield* verifyLedgerChain(root);
    const fs = yield* FsService;
    yield* fs.makeDirectory(outDir);
    const dest = path.join(outDir, "ledger.json");
    yield* fs.writeAtomic(dest, json(report));
    return { out: dest, report };
  });
}

export function exportSoc2Pack(root: string, outDir: string): Effect.Effect<Exported, FsError | BadInput, FsService | GitService> {
  return Effect.gen(function* () {
    const fs = yield* FsService;
    yield* fs.makeDirectory(outDir);
    const { report } = yield* exportLedgerJson(root, outDir);
    yield* fs.writeAtomic(path.join(outDir, "control-map.json"), json({ schema_version: "1.0.0", controls: SOC2_CONTROL_MAP }));
    const runsDir = path.join(root, REL_RUNS_DIR);
    // eslint-disable-next-line no-restricted-syntax -- refusal-ok: NotFound is a service failure, not a refusal; no runs directory copied nothing in 4.x
    const names = yield* fs.readDirectory(runsDir).pipe(Effect.catchTag("NotFound", () => Effect.succeed(null)));
    if (names !== null) {
      yield* fs.makeDirectory(path.join(outDir, "runs"));
      for (const name of names.filter((n) => n.endsWith(".json"))) {
        yield* fs.writeAtomic(path.join(outDir, "runs", name), yield* fs.readBytes(path.join(runsDir, name)));
      }
    }
    return { out: outDir, report };
  });
}

/** The hub export envelope (ADR-0061): the canonical run record, optionally signed with the git signing key. */
export const EXPORT_ENVELOPE_SCHEMA_VERSION = "2.0.0" as const;

export interface ExportEnvelope {
  envelope_schema_version: typeof EXPORT_ENVELOPE_SCHEMA_VERSION;
  payload_b64: string;
  signature?: ReceiptSignature;
}

export function writeExportEnvelope(
  root: string,
  record: RunRecord,
  outPath: string,
  sign: boolean,
): Effect.Effect<string, FsError | BadInput, FsService | GitService | ProcService> {
  return Effect.gen(function* () {
    const canonical = canonicalReceiptUtf8(record);
    const envelope: ExportEnvelope = { envelope_schema_version: EXPORT_ENVELOPE_SCHEMA_VERSION, payload_b64: Buffer.from(canonical, "utf8").toString("base64") };
    if (sign) {
      const signature = yield* signReceiptMessageEffect(root, canonical, "canonical_json_utf8");
      if (!signature) {
        return yield* Effect.fail(
          refusal(GXT_ERROR.INVALID_ARGUMENT, "gantry verify --export --sign: no local SSH/GPG signing key is configured", { hint: "configure user.signingkey and gpg.format", exitCode: EXIT_CODE.USAGE }),
        );
      }
      envelope.signature = signature;
    }
    const target = path.resolve(root, outPath);
    const fs = yield* FsService;
    yield* fs.makeDirectory(path.dirname(target));
    yield* fs.writeAtomic(target, json(envelope));
    return target;
  });
}

/** The run record an envelope carries. A 1.x envelope (a pre-4.0 attestation receipt) is refused. */
export function readExportEnvelope(text: string): Effect.Effect<RunRecord, BadInput> {
  const invalid = (why: string): BadInput =>
    refusal(GXT_ERROR.INVALID_ARGUMENT, `export envelope: ${why}`, { hint: "re-export it with gantry verify --export (envelope 2.0 over the run record)", exitCode: EXIT_CODE.USAGE });
  return Effect.gen(function* () {
    const envelope = yield* Effect.try({ try: () => JSON.parse(text) as Partial<ExportEnvelope>, catch: () => invalid("not JSON") });
    if (envelope.envelope_schema_version !== EXPORT_ENVELOPE_SCHEMA_VERSION) {
      return yield* Effect.fail(invalid(`envelope_schema_version ${String(envelope.envelope_schema_version)} is not ${EXPORT_ENVELOPE_SCHEMA_VERSION}`));
    }
    const record = yield* Effect.try({
      try: () => JSON.parse(Buffer.from(envelope.payload_b64 ?? "", "base64").toString("utf8")) as Partial<RunRecord>,
      catch: () => invalid("not JSON"),
    });
    if (record.schema !== RUN_RECORD_SCHEMA || record.status !== "PASS" || !checksPassed(record) || typeof record.msn_id !== "string") return yield* Effect.fail(invalid(`payload is not a passing ${RUN_RECORD_SCHEMA}`));
    return record as RunRecord;
  });
}
