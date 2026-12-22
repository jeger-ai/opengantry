import { Effect } from "effect";
import { type FsError, FsService, type ProcBroken } from "#git/services.js";
import type { CommandEnv } from "../output/command-boundary.js";
import { approveContractPrompt } from "./approve-prompt.js";
import { normalizeContract, parseContractYaml } from "#missions/contract/contract-hash.js";
import { proposeContract } from "#missions/contract/propose.js";
import { GXT_ERROR } from "#core/error-codes.js";
import { refusal, type Refusal } from "#core/refusal.js";
import { logInfo } from "../output/cli-io.js";
import { resolveSkillKeyForLegislation, runLegislate, type LegislateFailure, type LegislateOptions, type LegislateResult } from "./legislate.js";
import { loadWorkspaceEffect } from "#missions/workspace.js";
import type { MissionContract } from "#core/contract-types.js";

export interface FromIntentOptions extends LegislateOptions {
  fromIntent?: boolean;
  yes?: boolean;
  contractFile?: string;
}

const loadContractFile = (file: string): Effect.Effect<MissionContract, FsError | Refusal, FsService> =>
  Effect.flatMap(Effect.flatMap(Effect.service(FsService), (fs) => fs.readText(file)), parseContractYaml);

/** Propose (or load) a contract, optionally prompt, then legislate. */
export function runLegislateFromIntent(options: FromIntentOptions): Effect.Effect<LegislateResult, LegislateFailure | ProcBroken, CommandEnv> {
  return Effect.gen(function* () {
    const { root, manifest } = yield* loadWorkspaceEffect();
    const resolved = yield* resolveSkillKeyForLegislation({
      root,
      manifest,
      intent: options.intent,
      skillKey: options.skillKey,
    });
    if (!resolved.ok) {
      return yield* refusal(GXT_ERROR.INVALID_ARGUMENT, `legislate: ${resolved.reason}`, { exitCode: 2 });
    }

    const proposed = yield* proposeContract({
      root,
      manifest,
      intent: options.intent,
      skillKey: resolved.skillKey,
      paths: options.paths,
      gateCommand: options.gateCommand,
      gateSuccessSubstring: options.gateSuccessSubstring,
    });

    let contract = options.contractFile?.trim()
      ? yield* loadContractFile(options.contractFile.trim())
      : options.contract
        ? normalizeContract(options.contract)
        : proposed.contract;

    if (options.fromIntent === true && !options.contractFile?.trim()) {
      const decision = yield* approveContractPrompt({
        contract,
        gate: proposed.gate,
        rationale: proposed.rationale,
        yes: options.yes,
      });
      if (decision.action === "quit") {
        logInfo("legislate: contract rejected — no mission written");
        return { ok: false, exitCode: 2 } as const;
      }
      contract = decision.contract;
    }

    return yield* runLegislate({
      ...options,
      skillKey: resolved.skillKey,
      contract,
      gateCommand: options.gateCommand ?? proposed.gate.command,
      gateSuccessSubstring: options.gateSuccessSubstring ?? proposed.gate.successSubstring ?? undefined,
    });
  });
}
