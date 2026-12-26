// MSN-0512: ordinary work with a mission, in a repository as gantry init makes it. Each case failed or misled before.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { REL_PLANNER_SIGNING_PUB } from "#core/constants.js";
import { getRepoRoot } from "./test-git.js";

const CLI = path.join(getRepoRoot(), "dist/cli/index.js");
const PLANNER = "planner@example.org";
const EXECUTOR = "executor@example.org";
const NO_SSH = { skip: spawnSync("ssh-keygen", ["-?"]).error ? "ssh-keygen not available" : false };
const mission = (n: number): string => `.gitagent/missions/MSN-000${String(n)}.work.yaml`;
const record = (n: number): string => `.gitagent/runs/MSN-000${String(n)}.json`;

interface Repo {
  root: string;
  git: (...args: string[]) => string;
  gantry: (...args: string[]) => { code: number | null; out: string };
  /** git that may fail, and gantry with a standard input. */
  tryGit: (...args: string[]) => { code: number | null; out: string };
  feed: (input: string, ...args: string[]) => { code: number | null; out: string };
  write: (rel: string, body: string) => void;
  commit: (author: string, subject: string) => void;
  plan: (n: number) => void;
}

/** `gantry init` on main, with the hooks on; `gantry` is this build. */
function repo(): Repo {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "og-daily-")));
  const [root, bin] = [path.join(tmp, "app"), path.join(tmp, "bin")];
  for (const d of [root, bin]) fs.mkdirSync(d);
  fs.writeFileSync(path.join(bin, "gantry"), `#!/bin/sh\nexec "${process.execPath}" "${CLI}" "$@"\n`, { mode: 0o755 });
  const kept = Object.entries(process.env).filter(([k]) => !/^(GIT_|GANTRY_|npm_|NODE_)/i.test(k));
  const env = { ...Object.fromEntries(kept), PATH: [bin, path.dirname(process.execPath), "/usr/bin", "/bin"].join(path.delimiter), GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: os.devNull, NO_COLOR: "1" };
  const run = (cmd: string, args: string[], input = "") => {
    const r = spawnSync(cmd, args, { cwd: root, env, input, encoding: "utf8", timeout: 120_000 });
    return { code: r.status, out: r.stdout + r.stderr };
  };
  const git = (...args: string[]): string => {
    const r = run("git", args);
    assert.equal(r.code, 0, `git ${args.join(" ")}: ${r.out}`);
    return r.out.trim();
  };
  const write = (rel: string, body: string): void => {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), body);
  };
  const commit = (author: string, subject: string): void => void (git("add", "-A"), git("commit", "-qm", subject, `--author=x <${author}>`));
  const gantry = (...args: string[]) => run(path.join(bin, "gantry"), args);
  const r: Repo = {
    root, git, gantry, write, commit,
    tryGit: (...args) => run("git", args),
    feed: (input, ...args) => run(path.join(bin, "gantry"), args, input),
    plan: (n) => {
      write(mission(n), `msn_id: MSN-000${String(n)}\nskill_key: logic\ngate_command: echo OK\ngate_success_substring: OK\ntrace_rows: []\n`);
      commit(PLANNER, `[MSN-000${String(n)}] plan`);
    },
  };
  git("init", "-qb", "main");
  for (const [k, v] of [["user.email", PLANNER], ["user.name", "x"], ["commit.gpgsign", "false"]] as const) git("config", k, v);
  assert.equal(gantry("init", "--yes", "--no-ci").code, 0);
  write(".gitagent/foreman/PLANNER.allowlist", `${PLANNER}\n`);
  commit(PLANNER, "init");
  git("config", "core.hooksPath", ".githooks");
  return r;
}

/** Plan and work of mission `n` on the current branch. */
function work(r: Repo, n: number): void {
  r.plan(n);
  r.write(`src/lib/m${String(n)}.mjs`, `export const m = ${String(n)};\n`);
  r.commit(EXECUTOR, `[MSN-000${String(n)}] work`);
}
const ok = (r: { code: number | null; out: string }): void => assert.equal(r.code, 0, r.out);

test("a mission on a new branch: the record is written, committed under the strict hook, and passes the cage and a second plan", () => {
  const r = repo();
  r.git("checkout", "-qb", "task");
  assert.ok(!fs.existsSync(path.join(r.root, "EXECUTOR_LOG.md")), "a new branch has no stray log (MSN-0522)");
  r.write("EXECUTOR_LOG.md", "as the hook of 5.0.1 left it\n");
  r.plan(1);
  r.git("rm", "-q", "--cached", "--ignore-unmatch", "EXECUTOR_LOG.md");
  r.git("commit", "-q", "--amend", "--no-edit");
  r.write("src/lib/a.mjs", "export const a = 1;\n");
  r.git("add", "src");
  r.git("commit", "-qm", "[MSN-0001] work");
  assert.equal(r.git("status", "--porcelain"), "?? EXECUTOR_LOG.md");
  ok(r.gantry("mission", "pin", mission(1)));
  ok(r.gantry("hook", "install"));
  ok(r.gantry("cage", "--", "gantry", "verify", "--record"));
  r.git("add", ".gitagent/runs");
  r.git("commit", "-qm", "[MSN-0001] record"); // refused by the strict guard before
  fs.appendFileSync(path.join(r.root, mission(1)), "# clarified\n");
  r.git("add", mission(1));
  r.git("commit", "-qm", "[MSN-0001] plan again");
  ok(r.gantry("cage", "check", "--base", "main"));

  r.write("src/auth/a.mjs", "export {};\n");
  r.git("add", "src/auth");
  const drift = r.tryGit("commit", "-qm", "[MSN-0001] auth");
  assert.notEqual(drift.code, 0, "control: the strict guard still refuses a forbidden zone");
  assert.match(drift.out, /\[FORBIDDEN\] src\/auth\/a\.mjs/);
  r.git("rm", "-qrf", "src/auth");

  r.write("src/lib/b.mjs", "x\n");
  const dirty = r.gantry("verify", "--record");
  assert.deepEqual([dirty.code, /src\/lib\/b\.mjs/.test(dirty.out), /EXECUTOR_LOG/.test(dirty.out)], [2, true, false], dirty.out);
});

test("the starter zones hold the Planner's files, not the mission's", () => {
  const r = repo();
  r.git("checkout", "-qb", "task");
  for (const rel of [".gitagent/foreman/MANIFEST.yaml", ".gitagent/planner/RULES.md", ".gitagent/config.yaml"]) {
    fs.appendFileSync(path.join(r.root, rel), "# mine\n");
    r.commit(EXECUTOR, `[MSN-0001] ${rel}`);
    const c = r.gantry("cage", "check", "--base", "HEAD~1");
    assert.deepEqual([c.code, c.out.includes(rel)], [3, true], c.out);
  }
});

test("a failing verify inside runtime exec is no forbidden-zone violation, also where all of .gitagent/ is forbidden", () => {
  const r = repo();
  const manifest = ".gitagent/foreman/MANIFEST.yaml";
  r.write(manifest, fs.readFileSync(path.join(r.root, manifest), "utf8").replaceAll(/\[\.gitagent\/foreman\/.*?config\.yaml, /g, "[.gitagent/, "));
  r.commit(PLANNER, "as gantry 4 wrote it");
  work(r, 1);
  const exec = (script: string) => r.gantry("runtime", "exec", "--mission", mission(1), "--", "sh", "-c", script);
  ok(exec(`gantry verify --mission ${mission(1)}; true`));
  assert.ok(fs.existsSync(path.join(r.root, ".gitagent/tmp/NEXT_REMEDIATION.json")), "the verify in it failed and said so");
  assert.equal(exec("echo x >> .gitagent/config.yaml").code, 3, "control");
  r.git("checkout", "-q", "--", ".gitagent/config.yaml");
  r.write(manifest, fs.readFileSync(path.join(r.root, manifest), "utf8").replaceAll("[.gitagent/, ", "[.gitagent/tmp/, "));
  r.commit(PLANNER, "the scratch folder itself");
  ok(exec(`gantry verify --mission ${mission(1)}; true`));
});

test("a sync of main brings other missions' files; only this mission's own edits are judged, before CI and in it", () => {
  const r = repo();
  const manifest = ".gitagent/foreman/MANIFEST.yaml";
  r.write(manifest, fs.readFileSync(path.join(r.root, manifest), "utf8").replaceAll(/\[\.gitagent\/foreman\/.*?config\.yaml, /g, "[.gitagent/, "));
  r.commit(PLANNER, "as gantry 4 wrote it");
  r.git("checkout", "-qb", "task");
  work(r, 1);
  r.git("checkout", "-q", "main");
  work(r, 2);
  r.write(record(2), "{}\n");
  r.write("src/auth/main.mjs", "export {};\n");
  r.commit(EXECUTOR, "[MSN-0002] record");
  r.git("update-ref", "refs/remotes/origin/main", "main");
  r.git("checkout", "-q", "task");
  r.git("merge", "-q", "--no-edit", "main");
  ok(r.gantry("verify", "--mission", mission(1), "--record"));
  r.commit(EXECUTOR, "[MSN-0001] record");
  ok(r.gantry("ci", "verify-missions", "--base", "main", "--head", "HEAD"));

  r.write("src/auth/main.mjs", "export const open = true;\n");
  r.commit(EXECUTOR, "[MSN-0001] auth");
  for (const args of [["verify", "--mission", mission(1), "--record"], ["ci", "verify-missions", "--base", "main", "--head", "HEAD"]]) {
    const v = r.gantry(...args);
    assert.notEqual(v.code, 0, args.join(" "));
    assert.match(v.out, /src\/auth\/main\.mjs is in forbidden zone/);
    assert.doesNotMatch(v.out, /MSN-0002/);
  }
});

test("a merge that undoes what main changed in a forbidden zone is this mission's change, though no commit of its own touched the file", () => {
  const r = repo();
  r.write("src/auth/a.mjs", "export const open = true;\n");
  r.commit(PLANNER, "v0");
  r.git("checkout", "-qb", "side");
  r.git("commit", "-q", "--allow-empty", "-m", "side goes on");
  r.git("checkout", "-q", "main");
  r.write("src/auth/a.mjs", "export const open = false;\n");
  r.commit(PLANNER, "[MSN-0002] close");
  r.git("update-ref", "refs/remotes/origin/main", "main");
  r.git("checkout", "-qb", "task");
  work(r, 1);
  const verify = () => r.gantry("verify", "--mission", mission(1), "--record");
  ok(verify());
  r.git("clean", "-qfd", ".gitagent/runs");
  r.git("merge", "-q", "--no-commit", "--no-ff", "-s", "ours", "side");
  r.git("checkout", "side", "--", "src/auth/a.mjs");
  r.git("commit", "-qm", "[MSN-0001] merge side");
  assert.equal(r.git("show", "-s", "--format=%P", "HEAD").split(" ").length, 2, "a merge");
  assert.doesNotMatch(r.git("log", "-1", "--format=", "--name-only", "--cc"), /src\/auth/, "git does not list it for the merge");
  assert.match(verify().out, /src\/auth\/a\.mjs is in forbidden zone/);
  assert.match(r.gantry("ci", "verify-missions", "--base", "main", "--head", "HEAD").out, /src\/auth\/a\.mjs is in forbidden zone/);
});

test("with several merge bases a local verify judges every change since the stamp", () => {
  const r = repo();
  const auth = (v: string): void => r.write("src/auth/a.mjs", `export const v = "${v}";\n`);
  auth("B");
  r.commit(PLANNER, "B");
  r.git("branch", "other");
  r.git("checkout", "-qb", "task");
  r.plan(1);
  r.git("checkout", "-q", "other");
  r.write("notes.txt", "x\n");
  r.commit(PLANNER, "right");
  const right = r.git("rev-parse", "HEAD");
  spawnSync("sleep", ["1.1"]); // git compares with the newest merge base: A
  r.git("checkout", "-q", "main");
  auth("A");
  r.commit(PLANNER, "A");
  const left = r.git("rev-parse", "HEAD");
  // main takes both sides and goes on to C; the mission's branch takes both and keeps A.
  r.git("merge", "-q", "--no-edit", right);
  auth("C");
  r.commit(PLANNER, "C");
  r.git("update-ref", "refs/remotes/origin/main", "main");
  r.git("checkout", "-q", "task");
  r.git("merge", "-q", "--no-edit", right);
  r.git("merge", "-q", "--no-edit", left);
  assert.equal(r.git("merge-base", "--all", "main", "HEAD").split("\n").length, 2);
  assert.doesNotMatch(r.git("diff", "--name-only", "main...HEAD"), /src\/auth/, "git alone does not show it");
  assert.match(r.gantry("verify", "--mission", mission(1), "--record").out, /src\/auth\/a\.mjs is in forbidden zone/);
});

test("a mission whose trace rows quote the log needs it committed", () => {
  const r = repo();
  r.write(mission(1), "msn_id: MSN-0001\nskill_key: logic\ngate_command: echo OK && touch .git/gate-ran\ngate_success_substring: OK\ntrace_rows:\n  - {dod_id: '1', trace_quote: all good, anchor: '1', status: PASS}\n");
  r.commit(PLANNER, "[MSN-0001] plan");
  r.write("EXECUTOR_LOG.md", "all good\n");
  const verify = () => r.gantry("verify", "--mission", mission(1), "--record", "--skip-stale-evidence");
  const untracked = verify();
  assert.deepEqual([untracked.code, /needs a clean, committed working tree[^]*EXECUTOR_LOG\.md/.test(untracked.out)], [2, true], untracked.out);
  assert.ok(!fs.existsSync(path.join(r.root, ".git/gate-ran")), "refused before the gate");
  r.commit(EXECUTOR, "[MSN-0001] log");
  ok(verify());
});

test("a second verify without a record still says to record; a repeated gate failure is a loop", () => {
  const r = repo();
  work(r, 1);
  for (let i = 0; i < 2; i += 1) assert.match(r.gantry("verify", "--mission", mission(1), "--json").out, /"error_code": "GXT_RUN_RECORD_MISSING"/);
  r.write(mission(1), fs.readFileSync(path.join(r.root, mission(1)), "utf8").replace("echo OK", "echo no"));
  r.commit(PLANNER, "[MSN-0001] plan again");
  const twice = [0, 1].map(() => r.gantry("verify", "--mission", mission(1), "--json").out);
  assert.doesNotMatch(twice[0]!, /GXT_FINDINGS_RECURRED/);
  assert.match(twice[1]!, /GXT_FINDINGS_RECURRED/);
});

test("the pre-push hook judges a push of main itself", () => {
  const r = repo();
  r.git("update-ref", "refs/remotes/origin/main", "main");
  const base = r.git("rev-parse", "HEAD");
  r.write(mission(1), "msn_id: MSN-0001\nskill_key: logic\ngate_command: echo OK\ntrace_rows: []\n");
  r.commit(EXECUTOR, "[MSN-0001] my own plan");
  const push = () => r.feed(`refs/heads/main ${r.git("rev-parse", "HEAD")} refs/heads/main ${base}\n`, "hook", "pre-push", "origin", "x");
  const own = push();
  assert.notEqual(own.code, 0, own.out);
  assert.match(own.out, /verify --mission \.gitagent\/missions\/MSN-0001\.work\.yaml/);
  r.plan(1);
  fs.appendFileSync(path.join(r.root, mission(1)), "# approved\n");
  r.commit(PLANNER, "[MSN-0001] plan");
  ok(push());
});

test("a revert keeps the id of its own mission; two missions are still two", () => {
  const r = repo();
  work(r, 1);
  r.git("checkout", "-qb", "undo");
  r.plan(2);
  r.git("rm", "-q", "src/lib/m1.mjs");
  r.commit(EXECUTOR, '[MSN-0002] Revert "[MSN-0001] work"');
  ok(r.gantry("verify", "--mission", mission(2), "--record"));
  r.commit(EXECUTOR, "[MSN-0002] record");
  const ci = () => r.gantry("ci", "verify-missions", "--base", "main", "--head", "HEAD");
  ok(ci());
  r.write("src/lib/m3.mjs", "export {};\n");
  r.commit(EXECUTOR, "[MSN-0003] more");
  assert.match(ci().out, /mission contamination.*\[MSN-0002\], \[MSN-0003\]/);
  r.git("commit", "-q", "--amend", "--cleanup=verbatim", "-m", "  [MSN-0003] more");
  assert.match(ci().out, /mission contamination.*\[MSN-0002\], \[MSN-0003\]/, "a space in front hides no mission");
});

test("work on a mission that landed before asks for a new approval, not for a new mission", () => {
  const r = repo();
  r.plan(1);
  r.git("checkout", "-qb", "late");
  r.write("src/lib/a.mjs", "export {};\n");
  r.commit(EXECUTOR, "[MSN-0001] work");
  const v = r.gantry("ci", "verify-missions", "--base", "main", "--head", "HEAD");
  assert.notEqual(v.code, 0);
  assert.match(v.out, /MSN-0001\.work\.yaml is on the base already.*have the Planner change it/);
  assert.doesNotMatch(v.out, /gantry legislate/);
});

test("the perimeter takes git's own merge of two signed changes; one edited by hand needs a signature", NO_SSH, () => {
  const r = repo();
  const key = path.join(r.root, ".git", "key");
  execFileSync("ssh-keygen", ["-qt", "ed25519", "-N", "", "-C", "planner", "-f", key]);
  const rules = ".gitagent/planner/RULES.md";
  const text = fs.readFileSync(path.join(r.root, rules), "utf8");
  r.write(REL_PLANNER_SIGNING_PUB, `${PLANNER} ${fs.readFileSync(`${key}.pub`, "utf8").split(" ").slice(0, 2).join(" ")}\n`);
  r.commit(PLANNER, "keys");
  const signed = (body: string): void => {
    r.write(rules, body);
    r.git("add", "-A");
    r.git("-c", "gpg.format=ssh", "-c", `user.signingkey=${key}`, "commit", "-q", "-S", "-m", "[MSN-0001] rules");
  };
  r.git("checkout", "-qb", "pr");
  signed(`first line\n${text}`);
  r.git("checkout", "-q", "main");
  signed(`${text}\nlast line\n`);
  r.git("checkout", "-q", "pr");
  r.git("merge", "-q", "--no-edit", "main");
  const perimeter = () => r.gantry("perimeter", "--ci", "--base-ref", "main");
  const clean = perimeter();
  ok(clean);
  assert.match(clean.out, /all 1 commit\(s\) in range are signed; 1 merge\(s\) that git made without a conflict need no signature/);
  fs.appendFileSync(path.join(r.root, rules), "slipped in\n");
  r.git("add", "-A");
  r.git("commit", "-q", "--amend", "--no-edit");
  const edited = perimeter();
  assert.notEqual(edited.code, 0);
  assert.match(edited.out, /RULES\.md modified in unsigned commit/);
});

test("the answers draft holds each question once, names both placeholders, and a file that is no list is named", () => {
  const r = repo();
  const legislate = (file?: string) => r.gantry("legislate", "work on stuff", "--msn", "MSN-0001", "--skill-key", "logic", "--gate-command", "npm test", ...(file ? ["--interrogation-file", file] : []));
  const draft = (out: string) => JSON.parse(out.slice(out.indexOf("\n[") + 1, out.lastIndexOf("]") + 1)) as { finding_id: string; operator_answer: string; adr_refs?: string[] }[];
  const first = legislate();
  const rows = draft(first.out);
  assert.equal(/and ADR-NNNN by the decision record/.test(first.out), rows[0]!.adr_refs !== undefined, first.out);
  r.write(".gitagent/tmp/a.json", JSON.stringify([...rows, ...rows]));
  const again = draft(legislate(".gitagent/tmp/a.json").out);
  assert.equal(again.length, new Set(again.map((x) => x.finding_id)).size, "no question twice");
  for (const body of ["", "{}", "[1]", '[{"finding_id":"x"}]']) {
    r.write(".gitagent/tmp/b.json", body);
    const bad = legislate(".gitagent/tmp/b.json");
    assert.deepEqual([bad.code, /--interrogation-file \.gitagent\/tmp\/b\.json must hold a JSON list of answers/.test(bad.out)], [2, true], bad.out);
  }
});

test("ci verify-missions judges the commit it names: --head must be checked out, and the record committed (MSN-0517)", () => {
  const r = repo();
  r.git("checkout", "-qb", "task");
  work(r, 1);
  const planned = r.git("rev-parse", "HEAD");
  ok(r.gantry("verify", "--mission", mission(1), "--record"));
  ok(r.gantry("verify", "--mission", mission(1))); // before the commit, on this machine
  const ci = (head = "HEAD") => r.gantry("ci", "verify-missions", "--base", "main", "--head", head);
  for (const step of ["untracked", "staged"]) {
    if (step === "staged") r.git("add", record(1));
    const v = ci();
    assert.deepEqual([v.code === 0, /GXT_RUN_RECORD_MISSING/.test(v.out), /is not committed/.test(v.out)], [false, true, true], `${step}: ${v.out}`);
  }
  fs.appendFileSync(path.join(r.root, ".git/info/exclude"), ".gitagent/runs/\n");
  r.git("reset", "-q");
  assert.match(ci().out, /is not committed/, "ignored by git");
  r.git("add", "-f", record(1));
  r.commit(EXECUTOR, "[MSN-0001] record");
  ok(ci());
  ok(ci("task"));
  const other = ci(planned);
  assert.deepEqual([other.code, /is not checked out/.test(other.out)], [2, true], other.out);
});

test("an approval that landed by a squash merge stays used up, whatever main does with the mission (MSN-0517)", async (t) => {
  const r = repo();
  r.git("checkout", "-qb", "task");
  work(r, 1);
  r.git("checkout", "-q", "main");
  r.git("merge", "-q", "--squash", "task");
  r.commit(PLANNER, "work (#1)");
  r.git("branch", "landed");
  for (const [name, change] of [
    ["unchanged", () => {}],
    ["withdrawn", () => r.git("rm", "-q", mission(1))],
    ["renamed", () => r.git("mv", mission(1), ".gitagent/missions/MSN-0001.other.yaml")],
    ["approved again", () => fs.appendFileSync(path.join(r.root, mission(1)), "# more\n")],
  ] as const) {
    await t.test(name, () => {
      r.git("checkout", "-q", "-B", "main", "landed");
      change();
      if (r.git("status", "--porcelain") !== "") r.commit(PLANNER, "[MSN-0001] main goes on");
      r.git("checkout", "-q", "-B", "second", "task");
      r.write("src/lib/unapproved.mjs", "export {};\n");
      r.commit(EXECUTOR, "[MSN-0001] more");
      ok(r.gantry("verify", "--mission", mission(1), "--record"));
      r.commit(EXECUTOR, "[MSN-0001] record");
      const v = r.gantry("ci", "verify-missions", "--base", "main", "--head", "HEAD");
      assert.notEqual(v.code, 0, v.out);
      assert.match(v.out, /is older than this pull request/);
    });
  }
  r.git("checkout", "-q", "-B", "third", "landed");
  fs.appendFileSync(path.join(r.root, mission(1)), "# second pull request\n");
  r.commit(PLANNER, "[MSN-0001] plan again");
  ok(r.gantry("verify", "--mission", mission(1), "--record"));
  r.commit(EXECUTOR, "[MSN-0001] record");
  ok(r.gantry("ci", "verify-missions", "--base", "landed", "--head", "HEAD"));
});

test("a zone ./ holds in runtime exec, and a zone with a leading slash is refused (MSN-0517)", () => {
  const r = repo();
  const manifest = path.join(r.root, ".gitagent/foreman/MANIFEST.yaml");
  const body = fs.readFileSync(manifest, "utf8");
  const zones = (zone: string): void => fs.writeFileSync(manifest, body.replaceAll(/forbidden_zones: \[.*?\]/g, `forbidden_zones: ["${zone}"]`));
  r.plan(1);
  zones("./");
  assert.notEqual(fs.readFileSync(manifest, "utf8"), body);
  const exec = r.gantry("runtime", "exec", "--mission", mission(1), "--", "sh", "-c", "echo x > notes.txt");
  assert.deepEqual([exec.code, /notes\.txt/.test(exec.out)], [3, true], exec.out);
  for (const zone of ["/infra/", " infra/"]) {
    zones(zone);
    const doctor = r.gantry("doctor");
    assert.deepEqual([doctor.code === 0, doctor.out.includes(`"${zone}" covers no path`)], [false, true], doctor.out);
  }
});

test("init names a zone of the starter manifest that the repository has, and only when it wrote the manifest (MSN-0519)", () => {
  const r = repo();
  assert.doesNotMatch(r.gantry("init", "--yes", "--no-ci").out, /starter manifest forbids/);
  fs.rmSync(path.join(r.root, ".gitagent/foreman/MANIFEST.yaml"));
  assert.doesNotMatch(r.gantry("init", "--yes", "--no-ci").out, /starter manifest forbids/, "none of them exists");
  fs.rmSync(path.join(r.root, ".gitagent/foreman/MANIFEST.yaml"));
  r.write("src/core/a.mjs", "export {};\n");
  fs.mkdirSync(path.join(r.root, "src/db"), { recursive: true });
  fs.symlinkSync("schema", path.join(r.root, "src/db/schema")); // a link to itself cannot be read
  r.write(".gitagent/foreman/MANIFEST.json", '{"schema_version":"3.x"}\n'); // an old manifest beside it is no reason to fail
  const first = r.gantry("init", "--yes", "--no-ci");
  ok(first);
  fs.rmSync(path.join(r.root, ".gitagent/foreman/MANIFEST.json"));
  assert.match(first.out, /the starter manifest forbids src\/core\/, which this repository has/);
  assert.doesNotMatch(r.gantry("init", "--yes", "--no-ci").out, /starter manifest forbids/, "it is the user's manifest now");
});

test("hints name the way out: strict hook, an undone change, an old mission file, a replaced record, a far stamp (MSN-0519)", () => {
  const r = repo();
  r.git("checkout", "-qb", "task");
  work(r, 1);
  ok(r.gantry("mission", "pin", mission(1)));
  ok(r.gantry("hook", "install"));
  r.write(mission(2), "msn_id: MSN-0002\n");
  r.git("add", mission(2));
  const blocked = r.tryGit("commit", "-qm", "[MSN-0002] plan");
  assert.notEqual(blocked.code, 0);
  assert.ok(blocked.out.includes(`TMVC guard for ${mission(1)}, strict`), blocked.out);
  assert.match(blocked.out, /pin the mission this commit belongs to \(gantry mission pin <file>/);
  r.git("reset", "-q");
  fs.rmSync(path.join(r.root, mission(2)));
  ok(r.gantry("hook", "uninstall"));

  assert.match(r.gantry("legislate", "x", "--msn", "MSN-0001", "--skill-key", "logic", "--gate-command", "echo OK", "--out", mission(1)).out, /output already exists .*remove the file first/);
  for (let i = 0; i < 2; i += 1) r.git("commit", "-q", "--allow-empty", "-m", "later");
  assert.match(r.gantry("verify", "--mission", mission(1), "--scan-depth", "1").out, /NO_MSN_COMMITS.*newest 1 commits were searched.*--scan-depth/);

  ok(r.gantry("verify", "--mission", mission(1), "--record"));
  const rec = JSON.parse(fs.readFileSync(path.join(r.root, record(1)), "utf8")) as Record<string, unknown>;
  r.write(record(1), JSON.stringify({ ...rec, head: "0".repeat(40) }));
  r.commit(EXECUTOR, "[MSN-0001] a record of a commit that is gone");
  const gone = r.gantry("ci", "verify-missions", "--base", "main", "--head", "HEAD").out;
  assert.match(gone, /If a rebase or an amend replaced the commit the run record names, record again/);
  r.write("src/auth/a.mjs", "export {};\n");
  r.commit(EXECUTOR, "[MSN-0001] auth");
  assert.match(r.gantry("verify", "--mission", mission(1), "--record").out, /src\/auth\/a\.mjs is in forbidden zone.*take the change out of the branch/);
});

test("a release passes after main was synced into it under the newest mission's roots; a change of its own does not (MSN-0521)", () => {
  const r = repo();
  r.git("checkout", "-qb", "release/1.0");
  for (const n of [1, 2]) {
    r.git("checkout", "-qb", `m${String(n)}`, "release/1.0");
    work(r, n);
    ok(r.gantry("verify", "--mission", mission(n), "--record"));
    r.commit(EXECUTOR, `[MSN-000${String(n)}] record`);
    r.git("checkout", "-q", "release/1.0");
    r.git("clean", "-qf", "EXECUTOR_LOG.md"); // the checkout hook made it
    r.git("merge", "-q", "--no-ff", "-m", `Merge m${String(n)}`, `m${String(n)}`);
  }
  r.git("checkout", "-q", "main");
  r.write("src/lib/hotfix.mjs", "export {};\n");
  r.commit(PLANNER, "[MSN-0009] hotfix");
  r.git("checkout", "-q", "release/1.0");
  r.git("merge", "-q", "--no-ff", "-m", "Sync main", "main");
  const refs = (): void => ["main", "release/1.0"].forEach((b) => void r.git("update-ref", `refs/remotes/origin/${b}`, b));
  refs();
  const ci = () => r.gantry("ci", "verify-missions", "--base", "main", "--head", "HEAD");
  const synced = ci();
  ok(synced);
  assert.match(synced.out, /the newest mission is verified in full/);
  r.write("src/lib/dirty.mjs", "export {};\n");
  r.git("add", "-N", "src/lib/dirty.mjs");
  assert.match(ci().out, /GXT_RUN_RECORD_STALE/, "the checkout must be the commit");
  r.git("rm", "-qf", "src/lib/dirty.mjs");
  assert.match(r.gantry("verify", "--mission", mission(1), "--base-ref", "main").out, /GXT_RUN_RECORD_STALE/, "only the newest mission");
  // A sync somebody edited: the edit is not what the default branch has.
  const before = r.git("rev-parse", "HEAD");
  r.git("checkout", "-q", "main");
  r.write("notes.txt", "x\n");
  r.commit(PLANNER, "notes");
  r.git("checkout", "-q", "release/1.0");
  r.git("merge", "-q", "--no-ff", "--no-commit", "main");
  r.write("src/lib/hotfix.mjs", "export const sneaked = 1;\n");
  r.git("add", "-A");
  r.git("commit", "-qm", "Sync main again");
  refs();
  const edited = ci();
  assert.notEqual(edited.code, 0, edited.out);
  assert.match(edited.out, /GXT_RUN_RECORD_STALE[^]*src\/lib\/hotfix\.mjs/);
  r.git("reset", "-q", "--hard", before);
  r.write("src/lib/direct.mjs", "export {};\n");
  r.commit(EXECUTOR, "[MSN-0002] straight onto the release");
  refs();
  assert.notEqual(ci().code, 0);
});

test("nobody is told to make themselves Planner because the commit's author is not one (MSN-0521)", () => {
  const r = repo();
  r.write(mission(1), "msn_id: MSN-0001\nskill_key: logic\ngate_command: echo OK\ntrace_rows: []\n");
  r.commit(EXECUTOR, "[MSN-0001] plan by somebody else");
  for (const args of [["--json"], []]) {
    const { code, out } = r.gantry("verify", "--mission", mission(1), ...args);
    assert.notEqual(code, 0);
    assert.doesNotMatch(out, /planner set|gantry\.plannerEmails/, out);
    assert.match(out, /have a Planner read and commit the mission file/);
  }
});
