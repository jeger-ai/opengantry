// MSN-0476 (#400 S5.2): `gantry ci <check>`, what CI workflows and the dev gate call, and `gantry perimeter`.
import { Command } from "effect/cli";
import { bool, handle, json, optionalString } from "./command.js";

const ci = () => import("../commands/ci.js");
const base = optionalString("base", "Base ref (or BASE_SHA in the environment)");
const head = optionalString("head", "Head ref (default HEAD, or HEAD_SHA in the environment)");

const msnRange = Command.make("msn-range", { base, head }, (o) => handle(false, async () => (await ci()).runCiMsnRange(o))).pipe(
  Command.withDescription("Every non-merge commit in base..head touching an MSN-enforced path needs an [MSN-NNNN] subject, a gxt-bypass note or a trusted-automation verdict"),
);
const verifyMissions = Command.make("verify-missions", { base, head }, (o) => handle(false, async () => (await ci()).runCiVerifyMissions(o))).pipe(
  Command.withDescription("Full gantry verify on every mission file changed in base...head; a range that touches MSN-enforced paths needs one unless automation is trusted"),
);
const trustedAutomation = Command.make(
  "trusted-automation",
  { commit: optionalString("commit", "Judge one commit"), base: optionalString("base", "Base ref of a range"), head: optionalString("head", "Head ref of a range (default HEAD)") },
  (o) => handle(false, async () => (await ci()).runCiTrustedAutomation(o)),
).pipe(Command.withDescription("Print the trusted-automation verdict for one commit (--commit) or a range (--base, --head); exit 0 when eligible"));
const upgradeTmp = Command.make("upgrade-tmp", {}, () => handle(false, async () => (await ci()).runCiUpgradeTmp())).pipe(
  Command.withDescription("Fail when .gitagent/.upgrade-tmp/ has tracked files (it is gitignored staging)"),
);

export const ciCommand = Command.make("ci").pipe(
  Command.withDescription("Checks that CI and the dev gate run (path-scoped MSN subjects, PR mission verify, staging guard)"),
  Command.withSubcommands([msnRange, verifyMissions, trustedAutomation, upgradeTmp]),
);

export const perimeterCommand = Command.make(
  "perimeter",
  {
    baseRef: optionalString("base-ref", "Base ref for change detection (default: origin/main or main)"),
    ci: bool("ci", "Authoritative CI mode: fail on unsigned protected-file commits"),
    json: json("Emit structured JSON"),
  },
  (o) => handle(o.json, async () => (await import("../commands/perimeter.js")).runPerimeter(o)),
).pipe(Command.withDescription("Governance perimeter: protected-file guard"));
