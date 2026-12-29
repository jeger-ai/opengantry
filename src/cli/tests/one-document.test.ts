// MSN-0535 (issue #548): a command with --json or a structured --format prints one document on stdout, and nothing else.
import test from "node:test";
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { gantryCommand } from "../effect-cli/root.js";
import { gitCommit, gitInitCommit, writeMiniGantryRepo } from "./test-fixtures.js";
import { getRepoRoot } from "./test-git.js";
import { PLANNER_EMAIL } from "./test-shared.js";

const CLI = path.join(getRepoRoot(), "dist/cli/index.js");
const M = ".gitagent/missions/MSN-0999.m.yaml";

interface Ran {
  code: number;
  out: string;
  err: string;
}
const gantry = (cwd: string, args: readonly string[], env: Record<string, string> = {}): Promise<Ran> =>
  new Promise((resolve) => {
    const child = execFile(process.execPath, [CLI, ...args], { cwd, encoding: "utf8", env: { ...process.env, NO_COLOR: "1", GANTRY_PLANNER_EMAILS: PLANNER_EMAIL, ...env } }, (e, out, err) =>
      resolve({ code: e ? Number(e.code) : 0, out, err }),
    );
    child.stdin?.end();
  });

/** A repository with one stamped mission, a verify contract and a branch `start` before them. */
function repo(name: string, missions: readonly string[] = [M]): string {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `og-one-document-${name}-`)));
  writeMiniGantryRepo(root, getRepoRoot());
  const written = path.join(root, ".gitagent/missions/m.yaml");
  const mission = fs.readFileSync(written, "utf8");
  fs.rmSync(written);
  fs.writeFileSync(path.join(root, "verify.yaml"), "schema: opengantry.verify.v1\nchecks: [{ name: ok, run: 'true', expect: exit0 }]\n");
  fs.writeFileSync(path.join(root, "TARGET_ARCHITECTURE.yaml"), "schema_version: '0.4.0'\ndomain: code\nscan_roots: [src/**]\nlanguages: [typescript]\nlayers: [{ id: all, globs: [src/**] }]\nrules: []\n");
  fs.writeFileSync(path.join(root, ".gitagent/ARCHITECTURE.pointer.yaml"), "schema_version: '0.1.0'\nkind: file\nlocation: verify.yaml\nread_hint: read it\n");
  fs.mkdirSync(path.join(root, "src"), { recursive: true });
  fs.writeFileSync(path.join(root, "src/a.ts"), "export const a = 1;\n");
  gitInitCommit(root, "start", PLANNER_EMAIL);
  execFileSync("git", ["branch", "start"], { cwd: root });
  for (const file of missions) fs.writeFileSync(path.join(root, file), mission);
  gitCommit(root, "[MSN-0999] legislate", PLANNER_EMAIL);
  return root;
}

const json = (r: Ran): Record<string, unknown> => {
  try {
    return JSON.parse(r.out) as Record<string, unknown>;
  } catch {
    throw new Error(`stdout is not one JSON document (exit ${String(r.code)}): ${r.out.slice(0, 300)}\nstderr: ${r.err.slice(0, 300)}`);
  }
};
const oneXml = (r: Ran): void => assert.deepEqual([/^<\?xml[^]*<\/testsuites>\s*$/.test(r.out), r.out.split("<?xml").length], [true, 2], `exit ${String(r.code)}: ${r.out.slice(0, 400)}\n${r.err.slice(0, 400)}`);

interface Node {
  readonly name: string;
  readonly config: { readonly flags: readonly unknown[] };
  readonly subcommands: ReadonlyArray<{ readonly commands: ReadonlyArray<Node> }>;
}
/** The flag names in a command's config, also inside the wrappers for defaults and options. */
function flagNames(x: unknown, out = new Set<string>(), seen = new Set<unknown>()): Set<string> {
  if (typeof x !== "object" || x === null || seen.has(x)) return out;
  seen.add(x);
  const param = x as { _tag?: unknown; kind?: unknown; name?: unknown };
  if (param._tag === "Single" && param.kind === "flag") out.add(String(param.name));
  for (const v of Object.values(x)) flagNames(v, out, seen);
  return out;
}
const withJson = (c: Node, prefix: string[] = []): string[] =>
  c.subcommands.flatMap((g) => g.commands).flatMap((s) => [...(flagNames(s.config).has("json") ? [[...prefix, s.name].join(" ")] : []), ...withJson(s, [...prefix, s.name])]);

/** What follows each command that takes --json. A failure is a document too. A string says why a command is not run. */
const CASES: Record<string, readonly (readonly string[])[] | string> = {
  doctor: [[]],
  "planner show": [[]],
  perimeter: [[], ["--ci"]],
  "mission changed": [["--base-ref", "start"], ["--base-ref", "HEAD"]],
  verify: [["--mission", M], ["--changed-missions", "--base-ref", "start"], ["--changed-missions", "--base-ref", "HEAD"], ["--contract", "--base", "HEAD"], ["--contract", "--base", "nope"]],
  adapt: [["--from", "lights-on", "missing.md"]],
  "contract check": [["--mission", M]],
  "contract propose": [["change the docs", "--path", "docs/a.md"]],
  "contract show": [["--mission", M]],
  interrogate: [["change the docs"]],
  "runtime env": [["--mission", M]],
  // The worker shares stdout unless --no-stream keeps its output off it (test/conformance pins that).
  "runtime exec": [["--mission", M, "--no-stream", "--json", "--", process.execPath, "-e", "console.log('to stdout')"]],
  "context-request": [["--mission", M, "--reason", "try", "--path", "docs"]],
  "upgrade plan": [[]],
  "upgrade apply": [["--mission", M]],
  "migrate manifest": [["--dry-run"]],
  "migrate config": [["--dry-run"]],
  "migrate architecture-pointer": [["--dry-run"]],
  "migrate policy-pointer": [["--dry-run"]],
  "arch fetch": [[]],
  "arch check": [[]],
  "policy pull": [[]],
  "policy status": [[]],
  "policy diff": [[]],
  "ledger append": [["--mission", M]],
  "ledger verify": [[]],
  "ledger list": [[]],
  "ledger export": [[], ["--format", "soc2-pack", "--out", "pack"]],
  "ledger push": [[]],
  "ledger fetch": [[]],
  "deps fetch": [["--mission", M]],
  "deps check": [["--mission", M]],
  "npm ci": [["--base", "nope"]],
  "admission capabilities": [[]],
  "admission probe": "runs the sandbox of the machine; admission-probe-host.test.ts parses it",
  "admission serve": "runs until it is stopped; admission/broker-process.test.ts parses it",
  "admission stop": [[]],
  "admission reconcile": [["--assume-failed", "a/b"]],
  cage: [["--json", "--", process.execPath, "-e", "0"]],
  "cage check": [["--base", "start"]],
  "cage watch": "asks at a terminal; cage-watch tests parse its report",
  "cage suggest": [[]],
  "cage policy": [["--agent", "claude-code"]],
};

const file = (rel: string, text: string) => (root: string): void => fs.writeFileSync(path.join(root, rel), text);
/** What can be broken before a command starts, and which commands run then (all, or those that read the broken file). */
const STATES: Record<string, [breakIt: (root: string) => void, only?: (command: string, args: readonly string[]) => boolean]> = {
  "no git repository": [(root) => fs.renameSync(path.join(root, ".git"), path.join(root, "no-git"))],
  "manifest invalid": [file(".gitagent/foreman/MANIFEST.json", "{}")],
  "manifest missing": [(root) => fs.rmSync(path.join(root, ".gitagent/foreman/MANIFEST.json")), (c) => /^(?:arch|perimeter|context|verify)/.test(c)],
  "mission not YAML": [file(M, "a: [1\nb: }"), (_c, args) => args.includes(M)],
  "architecture files missing": [(root) => ["TARGET_ARCHITECTURE.yaml", ".gitagent/ARCHITECTURE.pointer.yaml"].forEach((f) => fs.rmSync(path.join(root, f))), (c) => c.startsWith("arch")],
  "architecture files invalid": [(root) => ["TARGET_ARCHITECTURE.yaml", ".gitagent/ARCHITECTURE.pointer.yaml"].forEach((f) => file(f, "a: 1\n")(root)), (c) => c.startsWith("arch")],
  "nothing to scan": [(root) => fs.rmSync(path.join(root, "src"), { recursive: true }), (c) => c === "arch check"],
};

test("a failure before a command starts is one JSON document too, with the exit code it ends with (MSN-0537)", async () => {
  const jobs = Object.entries(STATES).flatMap(([state, [breakIt, only]]) =>
    Object.entries(CASES).flatMap(([command, cases]) => (typeof cases === "string" || (only && !only(command, cases[0]!)) ? [] : [{ state, breakIt, args: [...command.split(" "), ...cases[0]!] }])),
  );
  jobs.push({ state: "--ratchet with files", breakIt: () => undefined, args: ["arch", "check", "src/a.ts", "--ratchet"] }, { state: "no pinned mission", breakIt: () => undefined, args: ["context-request", "--reason", "try", "--path", "docs"] });
  const template = repo("broken");
  const next = jobs.values();
  const bad: string[] = [];
  let [copies, failures] = [0, 0];
  const worker = async (): Promise<void> => {
    for (const { state, breakIt, args } of next) {
      const root = `${template}-${String((copies += 1))}`;
      fs.cpSync(template, root, { recursive: true, verbatimSymlinks: true });
      breakIt(root);
      const ran = await gantry(root, args.includes("--json") ? args : [...args, "--json"], { GIT_CEILING_DIRECTORIES: path.dirname(root) });
      try {
        const said = json(ran);
        if (said.status !== "failed") continue;
        failures += 1;
        assert.equal(said.exit_code, ran.code, "exit_code is the one the command ends with");
      } catch (e) {
        bad.push(`${state}: ${args.join(" ")}: ${(e as Error).message}`);
      }
    }
  };
  await Promise.all(Array.from({ length: 6 }, worker));
  assert.equal(bad.join("\n\n"), "");
  assert.ok(failures > 40, `the states break commands: ${String(failures)}`);
});

test("every command with --json prints one JSON document on stdout, whoever reads it", async () => {
  assert.deepEqual(Object.keys(CASES).sort(), withJson(gantryCommand as unknown as Node).sort(), "a command with --json needs a case here");
  const runs = Object.entries(CASES).flatMap(([command, cases]) => (typeof cases === "string" ? [] : cases.map((args) => [...command.split(" "), ...args, ...(args.includes("--json") ? [] : ["--json"])])));
  const next = runs.entries();
  const bad: string[] = [];
  const worker = async (): Promise<void> => {
    for (const [i, args] of next) {
      const dest = repo(`all-${String(i)}`);
      const ran = await gantry(dest, args, i % 2 === 0 ? {} : { GANTRY_AUDIENCE: "verifier" });
      try {
        json(ran);
      } catch (e) {
        bad.push(`${args.join(" ")}: ${(e as Error).message}`);
      }
    }
  };
  await Promise.all(Array.from({ length: 4 }, worker));
  assert.equal(bad.join("\n\n"), "");
});

test("context-request --json: the document is on stdout and says what was appended", async () => {
  const root = repo("request");
  const said = json(await gantry(root, ["context-request", "--mission", M, "--reason", "try", "--path", "docs", "--json"]));
  assert.deepEqual([said.status, said.mission, said.executor_log, said.staged], ["ok", M, "EXECUTOR_LOG.md", false]);
  assert.ok(fs.readFileSync(path.join(root, "EXECUTOR_LOG.md"), "utf8").includes(String(said.line)));
});

test("verify --changed-missions: an empty result, the one mission's document, or a refusal before anything runs", async () => {
  const one = repo("one");
  const changed = (root: string, base: string, ...flags: string[]) => gantry(root, ["verify", "--changed-missions", "--base-ref", base, ...flags]);
  const [none, sarif, junit, text] = await Promise.all([changed(one, "HEAD", "--json"), changed(one, "HEAD", "--format", "sarif"), changed(one, "HEAD", "--format", "junit"), changed(one, "HEAD")]);
  assert.deepEqual([none.code, json(none)], [0, { status: "ok", missions: [] }]);
  assert.deepEqual([sarif.code, (json(sarif).runs as { results: unknown[] }[]).map((r) => r.results)], [0, [[]]]);
  assert.deepEqual([junit.code, /<testsuites name="gantry" tests="0" failures="0">/.test(junit.out)], [0, true], junit.out);
  oneXml(junit);
  assert.deepEqual([text.code, text.out], [0, "gantry verify: no changed mission files vs HEAD\n"]);

  // The gate leaves a mark, so a run that was refused left none.
  const mark = (root: string, file: string): void => fs.writeFileSync(path.join(root, file), fs.readFileSync(path.join(root, file), "utf8").replace(/^gate_command:.*$/m, "gate_command: touch ran"));
  const files = [M, ".gitagent/missions/MSN-0999.n.yaml"];
  const two = repo("two", files);
  for (const f of files) mark(two, f);
  gitCommit(two, "[MSN-0999] a gate that leaves a mark", PLANNER_EMAIL);
  for (const flags of [["--json"], ["--format", "sarif"], ["--format", "junit"]]) {
    const r = await changed(two, "start", ...flags);
    assert.deepEqual([r.code, files.every((f) => r.out.includes(f)), fs.existsSync(path.join(two, "ran"))], [2, true, false], `${flags.join(" ")}: ${r.out}${r.err}`);
    if (flags.includes("junit")) oneXml(r);
    else json(r);
  }
  const human = await changed(two, "start");
  assert.deepEqual([files.every((f) => human.out.includes(`gantry verify: ${f} (changed vs start)`)), human.code === 2], [true, false], human.out + human.err);
});

test("verify --contract: --format wins over --json, as it does for a mission", async () => {
  const root = repo("contract");
  const run = (...flags: string[]) => gantry(root, ["verify", "--contract", "--base", "HEAD", ...flags]);
  const [both, junit, sarif, plain, text] = await Promise.all([run("--json", "--format", "junit"), run("--format", "junit"), run("--json", "--format", "sarif"), run("--json"), run("--json", "--format", "text")]);
  oneXml(both);
  const timeless = (s: string): string => s.replace(/time="[^"]*"/g, "");
  assert.equal(timeless(both.out), timeless(junit.out));
  assert.equal(json(sarif).version, "2.1.0");
  assert.deepEqual([json(plain).status, json(text).status], ["pass", "pass"]);
});

test("what a script reads comes for every audience; the rest stays silent for the verifier", async () => {
  const root = repo("audience");
  const verifier = { GANTRY_AUDIENCE: "verifier" };
  for (const args of [["runtime", "env", "--mission", M], ["runtime", "env", "--mission", M, "--format", "text"], ["mission", "changed", "--base-ref", "start"]]) {
    const [plain, quiet] = await Promise.all([gantry(root, args), gantry(root, args, verifier)]);
    assert.deepEqual([quiet.code, quiet.out, plain.out.length > 0], [0, plain.out, true], args.join(" "));
  }
  assert.equal((await gantry(root, ["mission", "validate", M], verifier)).out, "");
});
