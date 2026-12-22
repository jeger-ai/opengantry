// MSN-0479 (#400 S5.5): `gantry policy`, `ledger`, `deps`, `npm ci` and `mcp serve` on effect/cli, with commander's
// flags and handlers.
import { Command, Flag } from "effect/cli";
import { bool, handle, json, optionalString } from "./command.js";

const asJson = { json: json("JSON") };
const policy = () => import("../commands/policy.js");
const ledger = () => import("../commands/ledger.js");
const deps = () => import("../commands/deps.js");

export const policyCommand = Command.make("policy").pipe(
  Command.withDescription("Org policy floor (ADR-0042)"),
  Command.withSubcommands([
    Command.make("pull", asJson, (o) => handle(o.json, async () => (await policy()).runPolicyPull(o))).pipe(Command.withDescription("Fetch and pin org policy bundle")),
    Command.make("status", asJson, (o) => handle(o.json, async () => (await policy()).runPolicyStatus(o))).pipe(Command.withDescription("Show effective org policy")),
    Command.make("diff", asJson, (o) => handle(o.json, async () => (await policy()).runPolicyDiff(o))).pipe(Command.withDescription("Compare local config to org floor")),
  ]),
);

const append = Command.make(
  "append",
  { fromEnvelope: optionalString("from-envelope", "Hub export envelope"), mission: optionalString("mission", "Mission file"), ...asJson },
  (o) => handle(o.json, async () => (await ledger()).runLedgerAppend(o)),
).pipe(Command.withDescription("Append a digest-only ledger entry"));

const verify = Command.make("verify", { ...asJson, requireSignatures: bool("require-signatures", "Fail on an entry without a valid signature") }, (o) =>
  handle(o.json, async () => (await ledger()).runLedgerVerify(o)),
).pipe(Command.withDescription("Verify the ledger hash chain"));

const exportLedger = Command.make(
  "export",
  { format: Flag.String("format").pipe(Flag.withDescription("json|soc2-pack"), Flag.withDefault("json")), out: optionalString("out", "Output directory"), ...asJson },
  (o) => handle({ json: o.json, format: o.format }, async () => (await ledger()).runLedgerExport(o)),
).pipe(Command.withDescription("Export ledger JSON or a SOC 2 pack"));

export const ledgerCommand = Command.make("ledger").pipe(
  Command.withDescription("Compliance ledger on refs/gxt/ledger (ADR-0043)"),
  Command.withSubcommands([
    append,
    verify,
    Command.make("list", asJson, (o) => handle(o.json, async () => (await ledger()).runLedgerList(o))).pipe(Command.withDescription("List ledger entries")),
    exportLedger,
    Command.make("push", asJson, (o) => handle(o.json, async () => (await ledger()).runLedgerPush(o))).pipe(Command.withDescription("Push refs/gxt/ledger to origin")),
    Command.make("fetch", asJson, (o) => handle(o.json, async () => (await ledger()).runLedgerFetch(o))).pipe(Command.withDescription("Fetch refs/gxt/ledger from origin")),
  ]),
);

const mission = optionalString("mission", "Mission path (.md or .yaml); defaults to pinned mission");

const depsFetch = Command.make("fetch", { mission, ...asJson }, (o) => handle(o.json, async () => (await deps()).runDepsFetch(o))).pipe(
  Command.withDescription("Fetch depends_on ledger refs"),
);

const depsCheck = Command.make(
  "check",
  { mission, since: optionalString("since", "Check every mission file changed since this ref, e.g. the previous release tag"), ...asJson },
  (o) => handle(o.json, async () => (await deps()).runDepsCheck(o)),
).pipe(Command.withDescription("Evaluate depends_on against fetched refs (one mission, or every mission changed since a ref)"));

export const depsCommand = Command.make("deps").pipe(
  Command.withDescription("Cross-repo mission dependencies (ADR-0044)"),
  Command.withSubcommands([depsFetch, depsCheck]),
);

/** `gantry npm ci`: an admitted install (issue #355 slice 4, ADR-0062 decision 5). */
const npmCi = Command.make(
  "ci",
  {
    base: Flag.String("base").pipe(Flag.withDescription("Base commit whose verify.yaml dependencies policy and approvals decide")),
    dir: optionalString("dir", "Project directory holding the lockfile (default: .)"),
    auditUnconfinedScripts: bool("audit-unconfined-scripts", "Run approved install scripts without confinement and label the receipt audit"),
    json: json("Print the opengantry.dependency-install.v1 receipt"),
  },
  (o) => handle(o.json, async () => (await import("../commands/npm-ci.js")).runNpmCiCommand(o)),
).pipe(Command.withDescription("Install the admitted lockfile: base-commit policy, verified tarballs, npm ci --offline --ignore-scripts"));

export const npmCommand = Command.make("npm").pipe(
  Command.withDescription("npm installs gated by the base-commit dependency policy (ADR-0062)"),
  Command.withSubcommands([npmCi]),
);

// The handler returns once the server is connected; the process then lives as long as its stdin, as before.
const serve = Command.make("serve", {}, () => handle(false, async () => (await import("../commands/mcp-serve.js")).runMcpServe())).pipe(
  Command.withDescription("Start stdio MCP server exposing gxt_* tools"),
);

export const mcpCommand = Command.make("mcp").pipe(Command.withDescription("Model Context Protocol bridge for GXT workflows"), Command.withSubcommands([serve]));
