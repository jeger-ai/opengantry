import { Effect } from "effect";
import type { Manifest } from "#core/manifest.js";
import type { RefusalOf } from "#core/refusal.js";
import type { GXT_ERROR } from "#core/error-codes.js";
import type { FsService } from "#git/services.js";
import { mergeInterrogationAnswers } from "./answers.js";
import { computeGaps, type ComputeGapsInput } from "./gaps.js";
import {
  compareFindingSeverity,
  interrogationSha256,
  stableFindingId,
  type InterrogationFinding,
  type InterrogationFindingKind,
  type InterrogationRow,
  type PresentedQuestion,
} from "#core/interrogation.js";

interface RunInterrogateInput {
  root: string;
  manifest: Manifest;
  intent: string;
  skillKey: string;
  gateCommand: string;
  gateSuccessSubstring: string | null;
  paths: string[];
  interrogation?: InterrogationRow[];
  tmvcRoots?: string[];
}

export type InterrogateResult =
  | {
      status: "halt";
      next_question: PresentedQuestion;
      remaining_count: number;
    }
  | {
      status: "clear";
      interrogation: InterrogationRow[];
      interrogation_sha256: string;
      declared_paths: string[];
    };

function presentFinding(finding: InterrogationFinding): PresentedQuestion {
  return {
    finding_id: finding.finding_id,
    kind: finding.kind,
    question: finding.question,
    hypothesis: finding.hypothesis,
    evidence: finding.evidence,
    risk_tier: finding.risk_tier,
  };
}

export function runInterrogate(input: RunInterrogateInput): Effect.Effect<InterrogateResult, RefusalOf<typeof GXT_ERROR.INVALID_ARGUMENT>, FsService> {
  return Effect.gen(function* () {
  const gapsInput: ComputeGapsInput = {
    root: input.root,
    manifest: input.manifest,
    intent: input.intent,
    skillKey: input.skillKey,
    gateCommand: input.gateCommand,
    gateSuccessSubstring: input.gateSuccessSubstring,
    paths: input.paths,
    tmvcRoots: input.tmvcRoots,
  };
  const findings = yield* computeGaps(gapsInput);
  const { complete, unanswered } = yield* mergeInterrogationAnswers(
    findings,
    input.interrogation ?? [],
  );
  const next = unanswered[0] ?? null;
  if (next) {
    return {
      status: "halt",
      next_question: presentFinding(next),
      remaining_count: unanswered.length,
    };
  }
  const rows = complete.sort((a, b) => a.finding_id.localeCompare(b.finding_id));
  return {
    status: "clear",
    interrogation: rows,
    interrogation_sha256: interrogationSha256(rows),
    declared_paths: [...input.paths].map((p) => p.replace(/\\/g, "/")).sort(),
  } satisfies InterrogateResult;
  });
}

export { stableFindingId, compareFindingSeverity };
export type { InterrogationFindingKind };
