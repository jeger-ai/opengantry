import type { OutputAudience } from "#missions/mission-verify/hints.js";

const VALID_AUDIENCES: readonly OutputAudience[] = [
  "executor",
  "planner",
  "verifier",
  "platform",
];

export function parseAudience(raw: string | undefined): OutputAudience | undefined {
  if (!raw) return undefined;
  const v = raw.trim().toLowerCase();
  if (VALID_AUDIENCES.includes(v as OutputAudience)) {
    return v as OutputAudience;
  }
  return undefined;
}

export interface ResolvedAudience {
  audience?: OutputAudience;
  /** Set when CLI --audience was provided but not a known role. */
  invalidCli?: string;
}

/** CLI flag wins over env; invalid CLI value is reported via invalidCli. */
export function resolveAudience(
  cliRaw?: string,
  envRaw?: string,
): ResolvedAudience {
  const cli = cliRaw?.trim();
  if (cli) {
    const parsed = parseAudience(cli);
    if (!parsed) return { invalidCli: cli };
    return { audience: parsed };
  }
  return { audience: parseAudience(envRaw) };
}

export function formatAudienceNextStep(step: string, audience: OutputAudience | undefined): string {
  if (!audience || audience === "platform") return step;
  if (audience === "executor") {
    return step.startsWith("Constraint:") ? step : `Constraint: ${step}`;
  }
  if (audience === "planner") {
    return /^(Teacher:|git )/i.test(step) ? step : `Planner: ${step}`;
  }
  return step;
}

export interface AudienceNextStep {
  audience: OutputAudience;
  step: string;
}

const DEFAULT_NEXT_STEPS: AudienceNextStep[] = [
  { audience: "planner", step: 'gantry legislate "<intent>" --msn MSN-0001 --skill-key <key>' },
  { audience: "planner", step: "Planner: git commit -m \"[MSN-0001] legislate …\" including mission file" },
  { audience: "executor", step: "eval \"$(gantry runtime env --mission .gitagent/missions/<file>.yaml)\"" },
  { audience: "executor", step: 'git commit -m "[MSN-0001] …" with the work' },
  { audience: "verifier", step: "gantry verify --mission .gitagent/missions/<file>.yaml --record, then commit .gitagent/runs/<MSN>.json" },
  { audience: "platform", step: "git config core.hooksPath .githooks && gantry doctor" },
];

export const INIT_TAGGED_NEXT_STEPS: AudienceNextStep[] = [
  {
    audience: "platform",
    step: "edit .gitagent/foreman/MANIFEST.yaml (tmvc_roots, forbidden_zones, skills) and run gantry doctor",
  },
  { audience: "platform", step: "git config core.hooksPath .githooks" },
  { audience: "planner", step: 'gantry planner set "$(git config user.email)"' },
  { audience: "planner", step: 'gantry legislate "<intent>" --msn MSN-0001 --skill-key <manifest-key> --gate-command "npm test"' },
  { audience: "planner", step: 'Planner: git commit -m "[MSN-0001] legislate mission" including mission file' },
  { audience: "executor", step: "eval \"$(gantry runtime env --mission .gitagent/missions/<file>.yaml)\"" },
  { audience: "executor", step: 'git commit -m "[MSN-0001] …" with the work' },
  { audience: "verifier", step: "gantry verify --mission .gitagent/missions/<file>.yaml --record, then commit .gitagent/runs/<MSN>.json" },
  { audience: "platform", step: "source scripts/gxt-runtime-env.sh .gitagent/missions/<file>.yaml" },
  { audience: "platform", step: "gantry mission pin .gitagent/missions/<file>.yaml" },
  { audience: "platform", step: "gantry init --tutorial  # guided walkthrough (strict checks)" },
];

export function filterTaggedStepsForAudience(
  audience: OutputAudience | undefined,
  tagged: AudienceNextStep[],
): string[] {
  if (!audience) return tagged.map((t) => t.step);
  const filtered = [...new Set(tagged.filter((t) => t.audience === audience).map((t) => t.step))];
  if (filtered.length > 0) return filtered;
  const roleDefaults = DEFAULT_NEXT_STEPS.filter((s) => s.audience === audience).map((s) => s.step);
  return roleDefaults.length > 0 ? roleDefaults : tagged.map((t) => t.step);
}

export function audienceSectionTitle(audience: OutputAudience | undefined): string | null {
  if (!audience) return null;
  const labels: Record<OutputAudience, string> = {
    executor: "Executor next steps",
    planner: "Planner next steps",
    verifier: "Verifier next steps",
    platform: "Platform next steps",
  };
  return labels[audience];
}
