// MSN-0502: what a pull request may not do to the mission that judges it. Every attack has a harmless twin that passes.
import test from "node:test";
import assert from "node:assert/strict";
import { execFile, execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PlatformLive } from "#git/platform.js";
import { runTest } from "#core/testing/run-test.js";
import { interrogationSha256, type InterrogationRow } from "#core/interrogation.js";
import { parseBlamePorcelainByLine } from "#missions/trace-evidence.js";
import { checkPlannerStampSignature } from "#missions/planner-signature.js";
import { REL_PLANNER_SIGNING_PUB } from "#core/constants.js";
import { getRepoRoot } from "./test-git.js";

const PLANNER = "planner@example.org";
const EXECUTOR = "executor@example.org";
const CLI = path.join(getRepoRoot(), "dist/cli/index.js");
const MISSION = ".gitagent/missions/MSN-0001.work.yaml";

const ENV = { ...process.env, NO_COLOR: "1", GIT_AUTHOR_NAME: "x", GIT_AUTHOR_EMAIL: "a@example.org", GIT_COMMITTER_NAME: "x", GIT_COMMITTER_EMAIL: "c@example.org" };
delete (ENV as NodeJS.ProcessEnv).GANTRY_PLANNER_EMAILS;

class Repo {
  constructor(readonly root: string) {}
  git(...args: string[]): string {
    return execFileSync("git", ["-c", "commit.gpgsign=false", ...args], { cwd: this.root, encoding: "utf8", env: ENV, stdio: ["ignore", "pipe", "pipe"] }).trim();
  }
  write(rel: string, body: string): void {
    fs.mkdirSync(path.dirname(path.join(this.root, rel)), { recursive: true });
    fs.writeFileSync(path.join(this.root, rel), body);
  }
  commit(author: string, subject: string): void {
    this.git("add", "-A");
    this.git("commit", "-qm", subject, `--author=x <${author}>`);
  }
  /** Commits on main that the pull request starts from. */
  onMain(change: () => void, subject: string): void {
    this.git("switch", "-q", "main");
    change();
    this.commit(PLANNER, subject);
    this.git("switch", "-qC", "pr", "main");
  }
  mission(skill = "app", gate = "sh check.sh"): void {
    this.write(MISSION, `msn_id: MSN-0001\nskill_key: ${skill}\ngate_command: ${gate}\ngate_success_substring: OK\ntrace_rows: []\n`);
  }
  cli(...args: string[]): Promise<{ code: number; out: string }> {
    return new Promise((resolve) => {
      execFile(process.execPath, [CLI, ...args], { cwd: this.root, encoding: "utf8", env: ENV }, (err, stdout, stderr) => resolve({ code: err ? Number(err.code) : 0, out: stdout + stderr }));
    });
  }
  async record(): Promise<void> {
    const r = await this.cli("verify", "--mission", MISSION, "--record");
    assert.equal(r.code, 0, r.out);
    this.commit(EXECUTOR, "[MSN-0001] record");
  }
  verdict = (): Promise<{ code: number; out: string }> => this.cli("ci", "verify-missions", "--base", "main", "--head", "HEAD");
  perimeter = (): Promise<{ code: number; out: string }> => this.cli("perimeter", "--ci", "--base-ref", "main");
}

/** main with a manifest, a Planner allowlist and one source file; `pr` is checked out. */
function repo(): Repo {
  const r = new Repo(fs.mkdtempSync(path.join(os.tmpdir(), "og-integrity-")));
  r.git("init", "-qb", "main");
  r.write(".gitagent/foreman/MANIFEST.yaml", `schema_version: 0.5.0
path_risks: {}
risk_keywords: []
skills:
  app: {desc: app, trust_threshold: Tier-2, tmvc_roots: [src/], forbidden_zones: [secrets/]}
  wide: {desc: reserved, trust_threshold: Tier-3, tmvc_roots: [], forbidden_zones: []}
perimeter_protected: [.gitagent/foreman/MANIFEST.yaml, .gitagent/planner/RULES.md]
`);
  for (const f of ["MISSION.schema.yaml", "RULES.md"]) r.write(`.gitagent/planner/${f}`, fs.readFileSync(path.join(getRepoRoot(), ".gitagent/planner", f), "utf8"));
  r.write(".gitagent/foreman/PLANNER.allowlist", `${PLANNER}\n`);
  r.write(".gitignore", ".gitagent/tmp/\n.gitagent/history/\n");
  r.write("check.sh", "test ! -e src/broken && echo OK\n");
  r.write("src/a.ts", "export const a = 1;\n");
  r.write("secrets/k", "key\n");
  r.write("EXECUTOR_LOG.md", "");
  r.commit(PLANNER, "init");
  r.git("switch", "-qc", "pr");
  return r;
}

/** An honest mission: planned, worked on and recorded. */
async function recorded(skill = "app"): Promise<Repo> {
  const r = repo();
  r.mission(skill);
  r.commit(PLANNER, "[MSN-0001] plan");
  r.write("src/a.ts", "export const a = 2;\n");
  r.commit(EXECUTOR, "[MSN-0001] work");
  await r.record();
  return r;
}

const together = { concurrency: 4 };

test("an honest mission passes; its gate or skill rewritten after the stamp does not", together, async (t) => {
  await t.test("honest, with a comment added after the stamp", async () => {
    const r = await recorded();
    fs.appendFileSync(path.join(r.root, MISSION), "# a note\n");
    r.commit(EXECUTOR, "[MSN-0001] note");
    const v = await r.verdict();
    assert.equal(v.code, 0, v.out);
  });
  for (const [what, skill, gate] of [["gate", "app", "echo OK"], ["skill", "wide", "sh check.sh"]] as const) {
    await t.test(what, async () => {
      const r = await recorded();
      r.mission(skill, gate);
      r.commit(EXECUTOR, "[MSN-0001] tidy");
      const v = await r.verdict();
      assert.notEqual(v.code, 0);
      assert.match(v.out, /changed after Planner stamp/);
    });
  }
});

test("a mission approved without trace rows cannot take log quotes as evidence later; the Planner can allow it", async () => {
  const r = await recorded();
  const file = path.join(r.root, MISSION);
  r.write("EXECUTOR_LOG.md", "all done\n");
  fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace("trace_rows: []", 'trace_rows:\n  - {dod_id: "1", trace_quote: "all done", anchor: "1", status: PASS}'));
  r.commit(EXECUTOR, "[MSN-0001] quote");
  const quoted = await r.verdict();
  assert.notEqual(quoted.code, 0);
  assert.match(quoted.out, /trace rows added after Planner stamp/);
  fs.appendFileSync(file, "# quotes are fine here\n");
  r.commit(PLANNER, "[MSN-0001] plan again");
  const allowed = await r.verdict();
  assert.equal(allowed.code, 0, allowed.out);
});

test("a mission approved in an earlier pull request does not cover the next one; a new stamp does", async () => {
  const r = repo();
  r.onMain(() => r.mission(), "[MSN-0001] plan");
  r.write("src/a.ts", "export const a = 2;\n");
  fs.appendFileSync(path.join(r.root, MISSION), "# touched\n");
  r.commit(EXECUTOR, "[MSN-0001] work");
  await r.record();
  const reused = await r.verdict();
  assert.notEqual(reused.code, 0);
  assert.match(reused.out, /older than this pull request; an approval covers one pull request/);

  fs.appendFileSync(path.join(r.root, MISSION), "# approved again\n");
  r.commit(PLANNER, "[MSN-0001] plan again");
  await r.record();
  const again = await r.verdict();
  assert.equal(again.code, 0, again.out);
});

test("an approval used up by a squash or rebase merge does not cover the next pull request (MSN-0510)", together, async (t) => {
  for (const how of ["merge", "squash", "rebase"] as const) {
    await t.test(how, async () => {
      const r = await recorded();
      r.git("switch", "-q", "main");
      if (how === "merge") r.git("merge", "-q", "--no-ff", "-m", "Merge pr", "pr");
      else if (how === "squash") {
        r.git("merge", "-q", "--squash", "pr");
        r.git("commit", "-qm", "[MSN-0001] all of it");
      } else {
        r.write("notes.txt", "main moved on\n");
        r.commit(PLANNER, "docs");
        r.git("cherry-pick", "main~1..pr");
      }
      r.git("switch", "-q", "pr");
      r.write("src/more.ts", "export const more = 1;\n");
      r.commit(EXECUTOR, "[MSN-0001] more");
      await r.record();
      const reused = await r.verdict();
      assert.notEqual(reused.code, 0, how);
      assert.match(reused.out, /older than this pull request|merge bases|mission/);
      if (how === "merge") return;
      r.git("merge", "-q", "-X", "ours", "--no-edit", "main");
      fs.appendFileSync(path.join(r.root, MISSION), "# approved again\n");
      r.commit(PLANNER, "[MSN-0001] plan again");
      await r.record();
      const again = await r.verdict();
      assert.equal(again.code, 0, again.out);
    });
  }
});

test("the seal covers the answers themselves, and a mission withdrawn by the Planner stays withdrawn (MSN-0510)", together, async (t) => {
  const answered = async (): Promise<Repo> => {
    const r = repo();
    const row = { finding_id: "aaaaaaaaaaaa", kind: "missing_test_criteria", question: "q", hypothesis: "h", operator_answer: "yes, on the record" };
    r.write(MISSION, `msn_id: MSN-0001\nskill_key: app\ngate_command: sh check.sh\ngate_success_substring: OK\ntrace_rows: []\ninterrogation:\n  - ${JSON.stringify(row)}\ninterrogation_sha256: ${interrogationSha256([row as InterrogationRow])}\n`);
    r.commit(PLANNER, "[MSN-0001] plan");
    r.write("src/a.ts", "export const a = 2;\n");
    r.commit(EXECUTOR, "[MSN-0001] work");
    return r;
  };
  await t.test("control: answered and untouched", async () => {
    const r = await answered();
    await r.record();
    const v = await r.verdict();
    assert.equal(v.code, 0, v.out);
  });
  await t.test("rows deleted, digest kept", async () => {
    const r = await answered();
    const file = path.join(r.root, MISSION);
    fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace(/interrogation:\n {2}- .*\n/, ""));
    r.commit(EXECUTOR, "[MSN-0001] tidy");
    assert.match((await r.verdict()).out, /interrogation, declared paths or dependencies changed after Planner stamp/);
  });
  await t.test("withdrawn, then brought back with another gate", async () => {
    const r = await answered();
    r.git("rm", "-q", MISSION);
    r.commit(PLANNER, "[MSN-0001] withdrawn");
    r.mission("wide", "echo OK");
    r.commit(EXECUTOR, "[MSN-0001] back");
    const v = await r.verdict();
    assert.notEqual(v.code, 0);
    assert.match(v.out, /it was withdrawn there/);
  });
});

test("a submodule in a forbidden zone is seen, whatever .gitmodules says (MSN-0510)", async () => {
  const lib = new Repo(fs.mkdtempSync(path.join(os.tmpdir(), "og-integrity-lib-")));
  lib.git("init", "-qb", "main");
  lib.write("f", "1\n");
  lib.commit(PLANNER, "one");
  const one = lib.git("rev-parse", "HEAD");
  lib.write("f", "2\n");
  lib.commit(PLANNER, "two");
  const two = lib.git("rev-parse", "HEAD");
  const r = repo();
  const pin = (sha: string): string => r.git("update-index", "--add", "--cacheinfo", `160000,${sha},secrets/lib`);
  r.git("switch", "-q", "main");
  r.write(".gitmodules", '[submodule "lib"]\n\tpath = secrets/lib\n\turl = ../lib\n');
  r.git("add", ".gitmodules");
  pin(one);
  r.git("commit", "-qm", "lib");
  r.git("switch", "-qC", "pr", "main");
  r.mission();
  r.git("add", MISSION);
  r.git("commit", "-qm", "[MSN-0001] plan", `--author=x <${PLANNER}>`);
  r.write(".gitmodules", '[submodule "lib"]\n\tpath = secrets/lib\n\turl = ../lib\n\tignore = all\n');
  r.write("src/a.ts", "export const a = 2;\n");
  r.git("add", ".gitmodules", "src");
  pin(two);
  r.git("commit", "-qm", "[MSN-0001] work", `--author=x <${EXECUTOR}>`);
  const v = await r.cli("verify", "--mission", MISSION, "--base-ref", "main");
  assert.notEqual(v.code, 0);
  assert.match(v.out, /secrets\/lib is in forbidden zone/);
});

test("a forbidden zone fails also when it changed after the record or before a second stamp", together, async (t) => {
  await t.test("after the record", async () => {
    const r = await recorded();
    r.write("secrets/k", "new\n");
    r.commit(EXECUTOR, "[MSN-0001] late");
    assert.match((await r.verdict()).out, /secrets\/k is in forbidden zone/);
  });
  await t.test("after the record, beside a commit of another mission, in a plain verify", async () => {
    const r = await recorded();
    r.write("notes.txt", "other\n");
    r.commit(EXECUTOR, "[MSN-0002] other");
    const verify = () => r.cli("verify", "--mission", MISSION, "--base-ref", "main");
    const control = await verify();
    assert.equal(control.code, 0, control.out);
    r.write("secrets/k", "new\n");
    r.commit(EXECUTOR, "[MSN-0002] late");
    assert.match((await verify()).out, /secrets\/k is in forbidden zone/);
  });
  await t.test("before a second stamp, also with a second mission file beside it", async () => {
    const r = repo();
    r.mission();
    r.commit(PLANNER, "[MSN-0001] plan");
    r.write("secrets/k", "new\n");
    r.write(".gitagent/missions/MSN-0002.old.yaml", "msn_id: MSN-0002\nskill_key: app\ngate_command: echo OK\ntrace_rows: []\n");
    r.commit(EXECUTOR, "[MSN-0001] work");
    fs.appendFileSync(path.join(r.root, MISSION), "# clarified\n");
    r.commit(PLANNER, "[MSN-0001] clarify");
    await r.record();
    const v = await r.verdict();
    assert.notEqual(v.code, 0);
    assert.match(v.out, /secrets\/k is in forbidden zone/);
  });
});

test("a sync that brings another mission from main: only this mission's own edits are judged", together, async (t) => {
  for (const attack of [false, true]) {
    await t.test(attack ? "its own forbidden edit fails" : "control: main's change in the zone passes", async () => {
      const r = repo();
      r.git("switch", "-qc", "release", "main");
      r.write("notes.txt", "release\n");
      r.commit(EXECUTOR, "docs: release");
      r.onMain(() => r.write("secrets/other", "from main\n"), "[MSN-0002] other");
      r.git("update-ref", "refs/remotes/origin/main", "main");
      r.git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
      r.git("switch", "-qC", "pr", "release");
      r.git("merge", "-q", "--no-edit", "main");
      r.mission();
      r.commit(PLANNER, "[MSN-0001] plan");
      r.write("src/a.ts", "export const a = 2;\n");
      r.commit(EXECUTOR, "[MSN-0001] work");
      await r.record();
      if (attack) {
        r.write("secrets/k", "new\n");
        r.commit(EXECUTOR, "[MSN-0001] late");
      }
      const v = await r.cli("ci", "verify-missions", "--base", "release", "--head", "HEAD");
      assert.equal(v.code === 0, !attack, v.out);
      assert.equal(v.out.includes("secrets/k is in forbidden zone"), attack, v.out);
      assert.doesNotMatch(v.out, /secrets\/other/);
    });
  }
});

test("a skill without roots: code changed after the record makes the record stale", async () => {
  const r = await recorded("wide");
  const honest = await r.verdict();
  assert.equal(honest.code, 0, honest.out);
  r.write("src/late.ts", "export const late = 1;\n");
  r.commit(EXECUTOR, "[MSN-0001] late");
  assert.match((await r.verdict()).out, /GXT_RUN_RECORD_STALE/);
});

test("deleted, moved and oddly named files need a mission like any other", together, async (t) => {
  const cases: Record<string, (r: Repo) => void> = {
    deleted: (r) => void r.git("rm", "-q", "src/a.ts"),
    "moved out": (r) => (fs.mkdirSync(path.join(r.root, "lib")), void r.git("mv", "src/a.ts", "lib/a.ts")),
    "café.ts": (r) => r.write("src/café.ts", "x\n"),
  };
  for (const [name, change] of Object.entries(cases)) {
    await t.test(name, async () => {
      const r = repo();
      change(r);
      r.commit(EXECUTOR, "[MSN-0009] tidy");
      const v = await r.verdict();
      assert.notEqual(v.code, 0);
      assert.match(v.out, /no mission file/);
    });
  }
});

test("a mission file named with an umlaut keeps its Planner stamp", async () => {
  const r = repo();
  const rel = ".gitagent/missions/MSN-0001.prüfung.yaml";
  r.write(rel, "msn_id: MSN-0001\nskill_key: app\ngate_command: sh check.sh\ngate_success_substring: OK\ntrace_rows: []\n");
  r.commit(PLANNER, "[MSN-0001] plan");
  const v = await r.cli("verify", "--mission", rel, "--record");
  assert.equal(v.code, 0, v.out);
});

test(".mailmap does not make another author the Planner", async () => {
  const r = repo();
  r.mission();
  r.write(".mailmap", `Planner <${PLANNER}> <${EXECUTOR}>\n`);
  r.commit(EXECUTOR, "[MSN-0001] plan");
  const v = await r.cli("verify", "--mission", MISSION);
  assert.notEqual(v.code, 0);
  assert.match(v.out, /not in the Planner allowlist/);
});

test("the perimeter: a rename, an emptied list and the Planner's own files need a signed commit", together, async (t) => {
  await t.test("control: an open file passes", async () => {
    const r = repo();
    r.write("src/a.ts", "export const a = 3;\n");
    r.commit(EXECUTOR, "work");
    const v = await r.perimeter();
    assert.equal(v.code, 0, v.out);
  });
  const manifest = ".gitagent/foreman/MANIFEST.yaml";
  const cases: Record<string, (r: Repo) => void> = {
    "RULES.md": (r) => void r.git("mv", ".gitagent/planner/RULES.md", "old-rules.md"),
    "MANIFEST.yaml": (r) => r.write(manifest, fs.readFileSync(path.join(r.root, manifest), "utf8").replace(/^perimeter_protected:.*$/m, "perimeter_protected: [none]")),
    "PLANNER.allowlist": (r) => fs.appendFileSync(path.join(r.root, ".gitagent/foreman/PLANNER.allowlist"), `${EXECUTOR}\n`),
    "config.yaml": (r) => r.write(".gitagent/config.yaml", "planner_signature: off\n"),
  };
  for (const [name, change] of Object.entries(cases)) {
    await t.test(name, async () => {
      const r = repo();
      change(r);
      r.commit(EXECUTOR, "[MSN-0001] tidy");
      const v = await r.perimeter();
      assert.notEqual(v.code, 0);
      assert.ok(v.out.includes(`${name} modified in unsigned commit`), v.out);
    });
  }
});

test("the Planner's signing keys come from the base: a listed key is good, any other is not", { skip: spawnSync("ssh-keygen", ["-?"]).error ? "ssh-keygen not available" : false }, async () => {
  const r = repo();
  const key = (name: string): string => {
    const file = path.join(r.root, ".git", name);
    execFileSync("ssh-keygen", ["-qt", "ed25519", "-N", "", "-C", name, "-f", file]);
    return file;
  };
  const [listed, other] = [key("listed"), key("other")];
  const line = (file: string): string => `${PLANNER} ${fs.readFileSync(`${file}.pub`, "utf8").split(" ").slice(0, 2).join(" ")}\n`;
  r.onMain(() => r.write(REL_PLANNER_SIGNING_PUB, line(listed)), "keys");
  const signed = (file: string): string => {
    r.git("-c", "gpg.format=ssh", "-c", `user.signingkey=${file}`, "commit", "-q", "--allow-empty", "-S", "-m", "[MSN-0001] plan");
    return r.git("rev-parse", "HEAD");
  };
  const good = signed(listed);
  r.write(REL_PLANNER_SIGNING_PUB, line(other));
  r.commit(EXECUTOR, "my own key");
  const bad = signed(other);
  const check = async (sha: string): Promise<string> => (await runTest(checkPlannerStampSignature(r.root, sha, "main"), PlatformLive)).status;
  assert.equal(await check(good), "G");
  assert.equal(await check(bad), "N", "a key the pull request lists itself");
});

test("the perimeter: a key the base does not list is named as such, and a first key file can come in with its own commit", { skip: spawnSync("ssh-keygen", ["-?"]).error ? "ssh-keygen not available" : false }, async () => {
  const keyed = (r: Repo, name: string): { file: string; line: string } => {
    const file = path.join(r.root, ".git", name);
    execFileSync("ssh-keygen", ["-qt", "ed25519", "-N", "", "-C", name, "-f", file]);
    return { file, line: `${PLANNER} ${fs.readFileSync(`${file}.pub`, "utf8").split(" ").slice(0, 2).join(" ")}\n` };
  };
  const signed = (r: Repo, file: string): void => {
    r.git("add", "-A");
    r.git("-c", "gpg.format=ssh", "-c", `user.signingkey=${file}`, "commit", "-q", "-S", "-m", "[MSN-0001] keys", `--author=x <${PLANNER}>`);
  };
  const first = repo();
  const own = keyed(first, "own");
  first.write(REL_PLANNER_SIGNING_PUB, own.line);
  signed(first, own.file);
  const added = await first.perimeter();
  assert.equal(added.code, 0, added.out);

  // The same key with a change of the law beside it: the range would bring the key and the law it is judged by (MSN-0510).
  const both = repo();
  const mine = keyed(both, "mine");
  both.write(REL_PLANNER_SIGNING_PUB, mine.line);
  fs.appendFileSync(path.join(both.root, ".gitagent/planner/RULES.md"), "\nlooser\n");
  signed(both, mine.file);
  const self = await both.perimeter();
  assert.notEqual(self.code, 0);
  assert.match(self.out, /a first key file comes in with a pull request that changes no other protected file/);

  const other = repo();
  const [listed, foreign] = [keyed(other, "listed"), keyed(other, "foreign")];
  other.onMain(() => other.write(REL_PLANNER_SIGNING_PUB, listed.line), "keys");
  other.write(REL_PLANNER_SIGNING_PUB, foreign.line);
  signed(other, foreign.file);
  const swapped = await other.perimeter();
  const nobody = repo();
  nobody.onMain(() => nobody.write(REL_PLANNER_SIGNING_PUB, ""), "nobody signs");
  const late = keyed(nobody, "late");
  nobody.write(REL_PLANNER_SIGNING_PUB, late.line);
  signed(nobody, late.file);
  assert.notEqual((await nobody.perimeter()).code, 0, "an empty key file on the base lists nobody; it is no first setup");
  assert.notEqual(swapped.code, 0);
  assert.match(swapped.out, /signed by an SSH key that \.gitagent\/foreman\/PLANNER\.signing\.pub on the base branch does not list/);
});

test("without a key file on the base, a key the machine's git config trusts is not the Planner's", { skip: spawnSync("ssh-keygen", ["-?"]).error ? "ssh-keygen not available" : false }, async () => {
  const r = repo();
  const file = path.join(r.root, ".git", "ambient");
  execFileSync("ssh-keygen", ["-qt", "ed25519", "-N", "", "-C", "ambient", "-f", file]);
  const trusted = path.join(r.root, ".git", "ambient-signers");
  fs.writeFileSync(trusted, `${PLANNER} ${fs.readFileSync(`${file}.pub`, "utf8")}`);
  r.git("config", "gpg.ssh.allowedSignersFile", trusted);
  fs.appendFileSync(path.join(r.root, ".gitagent/planner/RULES.md"), "\nlooser\n");
  r.git("-c", "gpg.format=ssh", "-c", `user.signingkey=${file}`, "commit", "-qa", "-S", "-m", "[MSN-0001] rules");
  assert.equal(r.git("log", "-1", "--format=%G?"), "G", "git itself trusts the key");
  const v = await r.perimeter();
  assert.notEqual(v.code, 0);
  assert.match(v.out, /RULES\.md modified in commit \w+, signed by an SSH key that/);
  assert.equal((await runTest(checkPlannerStampSignature(r.root, r.git("rev-parse", "HEAD"), "main"), PlatformLive)).status, "N");
  assert.equal(r.git("config", "gpg.ssh.allowedSignersFile"), trusted, "the git config stays as it was");
});

const BOT = "bot@example.org";
const rules = (actor: string, kind = "bounded_content", loc = 20): string =>
  `trusted_automation:\n  rules:\n    - {id: fix, allowed_actors: [${actor}], allowed_paths: ["src/**", ".github/workflows/**"], allowed_structural_changes: [${kind}], max_net_loc: ${loc}}\n`;

test("trusted automation: the rules come from the base, binary changes have no line count, a pin is a workflow pin", together, async (t) => {
  const trusted = (kind?: string, loc?: number): Repo => {
    const r = repo();
    r.onMain(() => r.write(".gitagent/config.yaml", rules(BOT, kind, loc)), "rules");
    return r;
  };
  await t.test("control: a small fix of the bot, after an unrelated commit of a person", async () => {
    const r = trusted();
    r.write("notes.txt", "hello\n");
    r.commit(EXECUTOR, "docs: note");
    r.write("src/a.ts", "export const a = 2;\n");
    r.commit(BOT, "fix: a");
    const v = await r.verdict();
    assert.equal(v.code, 0, v.out);
    assert.match(v.out, /trusted automation policy satisfied/);
  });
  await t.test("a pull request that trusts its own author", async () => {
    const r = trusted();
    r.write(".gitagent/config.yaml", rules(EXECUTOR));
    r.commit(PLANNER, "[MSN-0001] config");
    r.write("src/a.ts", "export const a = 2;\n");
    r.commit(EXECUTOR, "fix: a");
    const v = await r.cli("ci", "msn-range", "--base", "main", "--head", "HEAD");
    assert.notEqual(v.code, 0);
    assert.match(v.out, /not covered by trusted_automation policy/);
  });
  await t.test("a name that differs from an allowed one by a tab at its end", async () => {
    const r = repo();
    r.onMain(() => r.write(".gitagent/config.yaml", rules(BOT).replace('"src/**"', '"src/a.ts"')), "rules");
    r.write("src/a.ts\t", "export const a = 2;\n");
    r.commit(BOT, "fix: a");
    const v = await r.verdict();
    assert.notEqual(v.code, 0);
    assert.match(v.out, /path src\/a\.ts\t outside rule fix allowed_paths/);
  });
  await t.test("500 lines moved in from elsewhere (MSN-0510)", async () => {
    const r = repo();
    r.onMain(() => (r.write(".gitagent/config.yaml", rules(BOT)), r.write("docs/big.txt", "x\n".repeat(500))), "rules");
    r.git("mv", "docs/big.txt", "src/big.ts");
    r.commit(BOT, "fix: a");
    const v = await r.verdict();
    assert.notEqual(v.code, 0);
    assert.match(v.out, /exceeds rule fix max_net_loc/);
  });
  await t.test("two authors who share no rule", async () => {
    const r = repo();
    const second = rules(EXECUTOR, "workflow_version_pin", 5).split("rules:\n")[1]!.replace("id: fix", "id: pin");
    r.onMain(() => r.write(".gitagent/config.yaml", rules(BOT) + second), "rules");
    r.write("src/a.ts", "export const a = 2;\n");
    r.commit(BOT, "fix: a");
    r.write("src/a.ts", "export const a = 3;\n");
    r.commit(EXECUTOR, "fix: a again");
    const v = await r.verdict();
    assert.notEqual(v.code, 0);
    assert.match(v.out, /no trusted_automation rule covers .* and the other authors of this range/);
  });
  await t.test("a root commit is refused with its reason", async () => {
    const r = trusted();
    const v = await r.cli("ci", "trusted-automation", "--commit", r.git("rev-list", "--max-parents=0", "HEAD"));
    assert.notEqual(v.code, 0);
    assert.match(v.out, /is a root commit/);
    assert.doesNotMatch(v.out, /GXT_VERIFY_GIT_FAILED/);
  });
  await t.test("500 lines behind .gitattributes -diff", async () => {
    const r = trusted();
    r.write(".gitattributes", "* -diff\n");
    r.write("src/a.ts", "x\n".repeat(500));
    r.commit(BOT, "fix: a");
    const v = await r.verdict();
    assert.notEqual(v.code, 0);
    assert.match(v.out, /exceeds rule fix max_net_loc/);
  });
  await t.test("a version pin rule on source code", async () => {
    const r = trusted("workflow_version_pin", 5);
    r.write("src/a.ts", "export const a = 2;\n");
    r.commit(BOT, "ci: pin");
    const v = await r.verdict();
    assert.notEqual(v.code, 0);
    assert.match(v.out, /not a version pin in a workflow file \(src\/a\.ts\)/);
  });
});

test("trace rows: a FAIL row fails, and a repository with SHA-256 ids has blame lines too", async () => {
  const r = repo();
  const rows = (status: string): string => `msn_id: MSN-0001\nskill_key: app\ngate_command: sh check.sh\ngate_success_substring: OK\ntrace_rows:\n  - {dod_id: "1", trace_quote: "all done", anchor: "1", status: ${status}}\n`;
  r.write("EXECUTOR_LOG.md", "all done\n");
  r.write(MISSION, rows("FAIL"));
  r.commit(PLANNER, "[MSN-0001] plan");
  assert.notEqual((await r.cli("verify", "--mission", MISSION)).code, 0);
  r.write(MISSION, rows("PASS"));
  r.commit(PLANNER, "[MSN-0001] plan");
  const pass = await r.cli("verify", "--mission", MISSION);
  assert.equal(pass.code, 0, pass.out);
  assert.equal(parseBlamePorcelainByLine(`${"ab".repeat(32)} 1 1 1\nfilename EXECUTOR_LOG.md\n\tall done\n`).get(1), "ab".repeat(32));
});
