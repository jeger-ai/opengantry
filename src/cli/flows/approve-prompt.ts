import { Effect } from "effect";
import os from "node:os";
import path from "node:path";
import readline from "node:readline/promises";
import YAML from "yaml";
import { GXT_ERROR } from "#core/error-codes.js";
import { refusal, type Refusal } from "#core/refusal.js";
import { formatContractBlock } from "#missions/contract/format.js";
import { normalizeContract, parseContractYaml } from "#missions/contract/contract-hash.js";
import type { MissionContract } from "#core/contract-types.js";
import { type FsError, FsService, type ProcBroken, ProcService } from "#git/services.js";
import { writeTextInPlace } from "../output/files.js";
import type { ProposedGate } from "#missions/contract/propose-gate.js";

export type ContractApproval =
  | { action: "approve"; contract: MissionContract }
  | { action: "quit" };

export interface ApproveContractInput {
  contract: MissionContract;
  gate?: ProposedGate;
  rationale?: string[];
  yes?: boolean;
  stdin?: NodeJS.ReadStream;
  stdout?: NodeJS.WriteStream;
}

type ApprovalFailure = Refusal | FsError | ProcBroken;

/** The contract as edited in $VISUAL, $EDITOR or vi, through a temporary file that is removed again. */
function editInEditor(contract: MissionContract): Effect.Effect<MissionContract, ApprovalFailure, FsService | ProcService> {
  const editor = process.env.VISUAL?.trim() || process.env.EDITOR?.trim() || "vi";
  const tmp = path.join(os.tmpdir(), `gantry-contract-${process.pid}.yaml`);
  return Effect.gen(function* () {
    const fs = yield* FsService;
    yield* writeTextInPlace(tmp, YAML.stringify({ contract }));
    const status = yield* Effect.scoped(
      Effect.flatMap(Effect.flatMap(Effect.service(ProcService), (proc) => proc.spawnScoped(editor, [tmp], { stdio: ["inherit", "inherit", "inherit"], group: false })), (child) => child.exit),
      // eslint-disable-next-line no-restricted-syntax -- refusal-ok: an editor that did not start or was killed has no exit status, as spawnSync reported it
    ).pipe(Effect.catchTag("ProcBroken", () => Effect.succeed(null)));
    if (status !== 0) return yield* refusal(GXT_ERROR.INVALID_ARGUMENT, `editor ${editor} exited ${String(status)}`, { exitCode: 2 });
    return yield* parseContractYaml(yield* fs.readText(tmp));
    // eslint-disable-next-line no-restricted-syntax -- refusal-ok: the cleanup of the temporary file is best-effort
  }).pipe(Effect.ensuring(Effect.ignore(Effect.flatMap(Effect.service(FsService), (fs) => fs.remove(tmp)))));
}

/** One line from the terminal. The interface is closed before anything else (the editor) reads the terminal. */
const askLine = (stdin: NodeJS.ReadStream, stdout: NodeJS.WriteStream, question: string): Effect.Effect<string> =>
  Effect.acquireUseRelease(
    Effect.sync(() => readline.createInterface({ input: stdin, output: stdout })),
    (rl) => Effect.promise((signal) => rl.question(question, { signal })),
    (rl) => Effect.sync(() => rl.close()),
  );

/**
 * TTY [a]pprove / [e]dit in $EDITOR / [q]uit. `--yes` skips the prompt. Non-TTY without `--yes`
 * exits 2 — CI must pass `--yes` or `--contract-file`.
 */
export function approveContractPrompt(input: ApproveContractInput): Effect.Effect<ContractApproval, ApprovalFailure, FsService | ProcService> {
  return Effect.gen(function* () {
    if (input.yes === true) return { action: "approve", contract: normalizeContract(input.contract) };

    const stdin = input.stdin ?? process.stdin;
    const stdout = input.stdout ?? process.stdout;
    if (!stdin.isTTY || !stdout.isTTY) {
      return yield* refusal(GXT_ERROR.INVALID_ARGUMENT, "gantry legislate --from-intent requires a TTY, or pass --yes / --contract-file", {
        hint: "Re-run in an interactive terminal, or gantry legislate --from-intent --yes …",
        exitCode: 2,
      });
    }

    let current = normalizeContract(input.contract);
    for (;;) {
      stdout.write(`${formatContractBlock(current, input.gate)}\n`);
      if (input.rationale && input.rationale.length > 0) {
        stdout.write(`Rationale:\n${input.rationale.map((r) => `  - ${r}`).join("\n")}\n`);
      }
      const answer = (yield* askLine(stdin, stdout, "[a]pprove / [e]dit in $EDITOR / [q]uit: ")).trim().toLowerCase();
      if (["a", "approve", "yes", "y"].includes(answer)) return { action: "approve", contract: current };
      if (["q", "quit", "n", "no"].includes(answer)) return { action: "quit" };
      if (answer === "e" || answer === "edit") current = yield* editInEditor(current);
      else stdout.write("Enter a, e, or q.\n");
    }
  });
}
