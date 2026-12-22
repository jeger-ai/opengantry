import { runBridgeSync } from "#core/run-bridge.js";
import { bridgePlatform } from "#git/bridge-platform.js";
import fs from "node:fs";
import { approveContractPrompt } from "./approve-prompt.js";
import { normalizeContract, parseContractYaml } from "#missions/contract/contract-hash.js";
import { proposeContract } from "#missions/contract/propose.js";
import { GXT_ERROR } from "#core/error-codes.js";
import { refusal } from "#core/refusal.js";
import { logInfo } from "../output/cli-io.js";
import { resolveSkillKeyForLegislation, runLegislate, type LegislateOptions, type LegislateResult } from "./legislate.js";
import { loadWorkspace } from "#missions/workspace.js";
import type { MissionContract } from "#core/contract-types.js";

export interface FromIntentOptions extends LegislateOptions {
  fromIntent?: boolean;
  yes?: boolean;
  contractFile?: string;
}

function loadContractFile(file: string): MissionContract {
  return runBridgeSync(parseContractYaml(fs.readFileSync(file, "utf8")), bridgePlatform());
}

/** Propose (or load) a contract, optionally prompt, then legislate. */
export async function runLegislateFromIntent(options: FromIntentOptions): Promise<LegislateResult> {
  const { root, manifest } = loadWorkspace();
  const resolved = resolveSkillKeyForLegislation({
    root,
    manifest,
    intent: options.intent,
    skillKey: options.skillKey,
  });
  if (!resolved.ok) {
    throw refusal(GXT_ERROR.INVALID_ARGUMENT, `legislate: ${resolved.reason}`, { exitCode: 2 });
  }

  const proposed = runBridgeSync(proposeContract({
    root,
    manifest,
    intent: options.intent,
    skillKey: resolved.skillKey,
    paths: options.paths,
    gateCommand: options.gateCommand,
    gateSuccessSubstring: options.gateSuccessSubstring,
  }), bridgePlatform());

  let contract = options.contractFile?.trim()
    ? loadContractFile(options.contractFile.trim())
    : options.contract
      ? normalizeContract(options.contract)
      : proposed.contract;

  if (options.fromIntent === true && !options.contractFile?.trim()) {
    const decision = await approveContractPrompt({
      contract,
      gate: proposed.gate,
      rationale: proposed.rationale,
      yes: options.yes,
    });
    if (decision.action === "quit") {
      logInfo("legislate: contract rejected — no mission written");
      return { ok: false, exitCode: 2 };
    }
    contract = decision.contract;
  }

  return runLegislate({
    ...options,
    skillKey: resolved.skillKey,
    contract,
    gateCommand: options.gateCommand ?? proposed.gate.command,
    gateSuccessSubstring: options.gateSuccessSubstring ?? proposed.gate.successSubstring ?? undefined,
  });
}
