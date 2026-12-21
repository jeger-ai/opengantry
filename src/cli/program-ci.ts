import type { Command } from "commander";

/** `gantry ci <check>` runs on effect/cli (MSN-0476, router.ts); description-only stubs for the root --help until S5.7. */
export function registerCiCommands(program: Command): void {
  const ci = program.command("ci").description("Checks that CI and the dev gate run (path-scoped MSN subjects, PR mission verify, staging guard)");
  ci.command("msn-range").description("Every non-merge commit in base..head touching an MSN-enforced path needs an [MSN-NNNN] subject, a gxt-bypass note or a trusted-automation verdict");
  ci.command("verify-missions").description("Full gantry verify on every mission file changed in base...head; a range that touches MSN-enforced paths needs one unless automation is trusted");
  ci.command("trusted-automation").description("Print the trusted-automation verdict for one commit (--commit) or a range (--base, --head); exit 0 when eligible");
  ci.command("upgrade-tmp").description("Fail when .gitagent/.upgrade-tmp/ has tracked files (it is gitignored staging)");
}
