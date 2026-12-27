import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import YAML from "yaml";

/**
 * 4.0.1: the CI workflow templates run in adopter repositories (gxt-validate.yml is installed by gantry init --ci and
 * gantry upgrade; docs/guides/ci.md says to copy gxt-attest-ingest.yml). They install @jeger-ai/opengantry from npm and
 * call only registered gantry commands; nothing of this repository's own build, scripts or examples.
 */

// Compiled to dist/cli/tests/, the repo root is three levels up. Import-free of src/cli/lib on purpose.
const REPO_ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const TEMPLATES = ["gxt-validate.yml", "gxt-attest-ingest.yml"] as const;
const REPO_INTERNAL = ["npm run build", "npm ci", "dist/cli", "scripts/npm-pack-check.sh", "scripts/check-changed-code.sh", "examples/iii-integration"];
const INSTALL = /npm install -g @jeger-ai\/opengantry@|npx -y -p @jeger-ai\/opengantry@/;

interface Step {
  name?: string;
  run?: string;
  uses?: string;
  with?: Record<string, unknown>;
}

function read(file: string): string {
  return fs.readFileSync(path.join(REPO_ROOT, "templates", ".github", "workflows", file), "utf8");
}

function jobs(file: string): Record<string, { steps: Step[] }> {
  return (YAML.parse(read(file)) as { jobs: Record<string, { steps: Step[] }> }).jobs;
}

function registeredCommands(): Set<string> {
  const doc = YAML.parse(fs.readFileSync(path.join(REPO_ROOT, ".gitagent", "registry", "commands.yaml"), "utf8")) as { entries: { name: string }[] };
  return new Set(doc.entries.map((e) => e.name));
}

/** Every `gantry <word> [<word>]` in a run script, comment lines dropped. */
function invocations(run: string): string[][] {
  const code = run
    .split("\n")
    .filter((l) => !l.trim().startsWith("#"))
    .join("\n");
  return [...code.matchAll(/(?<![\w@/-])gantry\s+([a-z][a-z-]*)(?:\s+([a-z][a-z-]*))?/g)].map((m) => [m[1]!, ...(m[2] ? [m[2]] : [])]);
}

/** The registered command an invocation names: a group with subcommands needs one of them. */
function resolve(words: string[], registered: Set<string>): string | undefined {
  const [first, second] = words;
  const isGroup = [...registered].some((n) => n.startsWith(`${first!} `));
  if (isGroup) return second && registered.has(`${first!} ${second}`) ? `${first!} ${second}` : undefined;
  return registered.has(first!) ? first : undefined;
}

test("ci template: no repository-internal build, script or example path", () => {
  for (const file of TEMPLATES) {
    const text = read(file);
    for (const needle of REPO_INTERNAL) assert.ok(!text.includes(needle), `${file} references ${needle}`);
  }
});

test("ci template: every job that runs gantry installs @jeger-ai/opengantry from npm first, and setup-node needs no lockfile", () => {
  let jobsWithGantry = 0;
  for (const file of TEMPLATES) {
    for (const [job, def] of Object.entries(jobs(file))) {
      const install = def.steps.findIndex((s) => INSTALL.test(s.run ?? ""));
      const first = def.steps.findIndex((s) => invocations(s.run ?? "").length > 0);
      for (const step of def.steps.filter((s) => s.uses?.startsWith("actions/setup-node@"))) {
        assert.equal(step.with?.cache, undefined, `${file} ${job}: setup-node cache needs a lockfile`);
        assert.equal(step.with?.["package-manager-cache"], false, `${file} ${job}: setup-node must not turn on npm caching (packageManager: npm without a lockfile fails)`);
      }
      if (first < 0) continue;
      jobsWithGantry += 1;
      assert.ok(install >= 0 && install < first, `${file} ${job} installs the CLI before calling gantry`);
    }
  }
  assert.equal(jobsWithGantry, 4, "manifest, msn_commits, mission_verify, attest_ingest");
});

test("ci template: every gantry invocation is a command in .gitagent/registry/commands.yaml", () => {
  const registered = registeredCommands();
  const seen = new Set<string>();
  for (const file of TEMPLATES) {
    for (const [job, def] of Object.entries(jobs(file))) {
      for (const step of def.steps) {
        for (const words of invocations(step.run ?? "")) {
          const name = resolve(words, registered);
          assert.ok(name, `${file} ${job}: gantry ${words.join(" ")} is not a registered command`);
          seen.add(name);
        }
      }
    }
  }
  assert.deepEqual(
    [...seen].sort(),
    ["ci msn-range", "ci verify-missions", "deps fetch", "doctor", "ledger append", "mission changed", "perimeter", "policy pull", "policy status", "verify"],
  );
});

test("ci template: gxt-validate keeps the job names branch protection relies on", () => {
  assert.deepEqual(Object.keys(jobs("gxt-validate.yml")), ["pr_governance", "manifest", "msn_commits", "mission_verify"]);
});

test("ci template: every install takes the current major of gantry (A6.6)", () => {
  const major = (JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "package.json"), "utf8")) as { version: string }).version.split(".")[0]!;
  const installs = TEMPLATES.flatMap((file) => [...read(file).matchAll(/@jeger-ai\/opengantry@(\S+)/g)].map((m) => m[1]));
  assert.deepEqual(installs, Array.from({ length: 4 }, () => `^${major}`));
});

test("pack check: a package.json without yaml among its runtime dependencies is refused (F18)", () => {
  const check = (pkg: object) => spawnSync(process.execPath, [path.join(REPO_ROOT, "scripts", "lib", "runtime-deps.mjs"), "yaml"], { input: JSON.stringify(pkg), encoding: "utf8" });
  assert.equal(check(JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "package.json"), "utf8")) as object).status, 0);
  const moved = check({ devDependencies: { yaml: "^2.6.1" } });
  assert.equal(moved.status, 1);
  assert.match(moved.stderr, /not a runtime dependency .*: yaml/);
  assert.match(fs.readFileSync(path.join(REPO_ROOT, "scripts", "npm-pack-check.sh"), "utf8"), /package\/package\.json \| node scripts\/lib\/runtime-deps\.mjs yaml/, "npm-pack-check runs it on the tarball");
});

test("ci template: release branches are a base, the default branch is named, a pinned policy is fetched (MSN-0519)", () => {
  const all = jobs("gxt-validate.yml");
  const script = (job: string, name: RegExp): string => all[job]!.steps.find((s) => name.test(s.name ?? ""))?.run ?? "";
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "og-ci-template-"));
  const sh = (run: string, env: NodeJS.ProcessEnv = {}) => spawnSync("bash", ["-eo", "pipefail", "-c", run], { cwd, encoding: "utf8", env: { ...process.env, ...env } });
  const governance = script("pr_governance", /base branch/);
  for (const [base, code] of [["main", 0], ["release/5.0", 0], ["feature", 1], ["my/release/5.0", 1], ["release", 1]] as const) {
    assert.equal(sh(governance, { BASE_REF: base, EXPECTED: "main" }).status, code, base);
  }
  assert.match(script("mission_verify", /default branch/), /git remote set-head origin "\$DEFAULT_BRANCH"/);

  const bin = path.join(cwd, "bin");
  fs.mkdirSync(bin);
  // `policy status` fails while a pin has no cache; `policy pull` rewrites the pointer.
  const pinnedNow = `grep -qE "[0-9a-f]{40}" .gitagent/foreman/POLICY.pointer.* 2>/dev/null`;
  fs.writeFileSync(path.join(bin, "gantry"), `#!/bin/sh\nif [ "$2" = status ]; then ! ${pinnedNow}; exit; fi\necho "pulled $*"\nfor f in .gitagent/foreman/POLICY.pointer.*; do echo changed > "$f"; done\n`, { mode: 0o755 });
  const git = (...args: string[]) => {
    const r = spawnSync("git", ["-c", "user.name=x", "-c", "user.email=x@example.org", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  git("init", "-q");
  const dir = path.join(cwd, ".gitagent/foreman");
  fs.mkdirSync(dir, { recursive: true });
  const commit = (file: string, body: string): string => {
    for (const f of fs.readdirSync(dir)) fs.rmSync(path.join(dir, f));
    if (body !== "") fs.writeFileSync(path.join(dir, file), body);
    git("add", "-A");
    git("commit", "-q", "--allow-empty", "-m", "x");
    return git("rev-parse", "HEAD");
  };
  const yaml = (pin: string, url = "https://git.example/policy.git", quote = '"') => `source:\n  kind: git\n  url: ${url}\nbundle_path: P.yaml\npinned_commit: ${quote}${pin}${quote}\nbundle_sha256: ${pin}${pin.slice(0, 24)}\n`;
  const json = (pin: string, url = "https://git.example/policy.git") => JSON.stringify({ source: { kind: "git", url }, pinned_commit: pin, bundle_sha256: pin }, null, 2);
  const [a, b] = ["a".repeat(40), "b".repeat(40)];
  for (const job of ["manifest", "msn_commits", "mission_verify"]) {
    const pull = (base: string) => sh(script(job, /org policy/), { BASE_SHA: base, PATH: `${bin}${path.delimiter}${process.env.PATH ?? ""}` });
    const empty = commit("", "");
    assert.deepEqual([pull(empty).status, pull(empty).stdout], [0, ""], "no pointer");
    const scaffold = commit("POLICY.pointer.yaml", read("../../.gitagent/foreman/POLICY.pointer.yaml"));
    assert.deepEqual([pull(scaffold).status, pull(scaffold).stdout], [0, ""], "the pointer gantry init writes");
    for (const [file, was, now] of [["POLICY.pointer.yaml", yaml(a), yaml(b)], ["POLICY.pointer.yaml", yaml(a, undefined, "'"), yaml(b, undefined, "'")], ["POLICY.pointer.json", json(a), json(b)]] as const) {
      const base = commit(file, was);
      commit(file, now);
      for (const at of [base, ""]) {
        const r = pull(at);
        assert.deepEqual([r.status, r.stdout], [0, "pulled policy pull\n"], `${file} ${r.stderr}`);
        assert.equal(fs.readFileSync(path.join(dir, file), "utf8"), now, "the pin stays as committed");
      }
    }
    const base = commit("POLICY.pointer.yaml", yaml(a));
    const evil = "https://evil.example/x.git";
    for (const [file, body] of [["POLICY.pointer.yaml", yaml(b, evil)], ["POLICY.pointer.yaml", yaml(a).replace("  url:", `  "ur\\x6c": ${evil}\n  # url:`)], ["POLICY.pointer.yaml", yaml(a).replace("policy.git\n", "policy.git\n    pinned_commit:abc\n")], ["POLICY.pointer.json", json(a, evil)]] as const) {
      commit(file, body);
      const r = pull(base);
      assert.deepEqual([r.status, /pulled/.test(r.stdout), /changes where the org policy comes from/.test(r.stdout)], [1, false, true], body);
    }
  }
});

test("attest workflow: an envelope that the pull request committed is removed before the step that writes one (MSN-0528)", () => {
  for (const file of [path.join("templates", ".github", "workflows", "gxt-attest-ingest.yml"), path.join(".github", "workflows", "gxt-attest-ingest.yml")]) {
    const doc = YAML.parse(fs.readFileSync(path.join(REPO_ROOT, file), "utf8")) as { jobs: Record<string, { steps: { name?: string; if?: string; run?: string }[] }> };
    const steps = Object.values(doc.jobs).flatMap((j) => j.steps);
    const write = steps.findIndex((s) => /--export envelope\.json/.test(s.run ?? ""));
    const commands = steps[write]!.run!.split("\n").map((l) => l.trim()).filter((l) => l !== "" && !l.startsWith("#"));
    assert.equal(commands[0], "rm -f envelope.json", file);
    const senders = steps.map((s, i) => [i, s] as const).filter(([, s]) => /envelope\.json/.test(`${s.if ?? ""}${s.run ?? ""}`) && !/--export/.test(s.run ?? ""));
    assert.ok(senders.length >= 2, file);
    for (const [i, s] of senders) {
      assert.ok(i > write, `${file}: ${String(s.name)} runs after it`);
      assert.ok(s.if!.includes("steps.mission.outputs.path != ''"), `${file}: ${String(s.name)} runs only when that step did`);
    }
  }
});
