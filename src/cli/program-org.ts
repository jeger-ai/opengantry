import type { Command } from "commander";

/** policy, ledger, deps, npm and the hidden admission group run on effect/cli (MSN-0479); these entries keep commander's help until S5.7. */
export function registerOrgControlPlaneCommands(program: Command): void {
  const policy = program.command("policy").description("Org policy floor (ADR-0042)");
  policy.command("pull").description("Fetch and pin org policy bundle");
  policy.command("status").description("Show effective org policy");
  policy.command("diff").description("Compare local config to org floor");

  const ledger = program.command("ledger").description("Compliance ledger on refs/gxt/ledger (ADR-0043)");
  ledger.command("append").description("Append a digest-only ledger entry");
  ledger.command("verify").description("Verify the ledger hash chain");
  ledger.command("list").description("List ledger entries");
  ledger.command("export").description("Export ledger JSON or a SOC 2 pack");
  ledger.command("push").description("Push refs/gxt/ledger to origin");
  ledger.command("fetch").description("Fetch refs/gxt/ledger from origin");

  const deps = program.command("deps").description("Cross-repo mission dependencies (ADR-0044)");
  deps.command("fetch").description("Fetch depends_on ledger refs");
  deps.command("check").description("Evaluate depends_on against fetched refs (one mission, or every mission changed since a ref)");

  const npm = program.command("npm").description("npm installs gated by the base-commit dependency policy (ADR-0062)");
  npm.command("ci").description("Install the admitted lockfile: base-commit policy, verified tarballs, npm ci --offline --ignore-scripts");

  const admission = program.command("admission", { hidden: true }).description("Operation admission (ADR-0063): the capability matrix, the sandbox probe and the local broker");
  admission.command("capabilities").description("Print the capability matrix: every platform x harness x family cell and its level");
  admission.command("probe").description("Run the sandbox canaries on this host with the generated Claude Code policy and print the cells they prove");
  admission.command("serve").description("Run the admission broker on a Unix domain socket (Linux; no confinement, no prevention claim)");
  admission.command("launch").description("Run a harness with a broker for its session: GANTRY_BROKER_SOCKET for its MCP server; the broker stops when it exits");
  admission.command("stop").description("Send SIGTERM to the admission broker recorded for this repository");
  admission.command("reconcile").description("Operator only, with no broker running: assert that an unknown host attempt failed (journaled as an assertion, not evidence)");
}
