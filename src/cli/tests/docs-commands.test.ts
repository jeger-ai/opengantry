// MSN-0508: the commands of the first-mission guide run in a new repository, in the order of the page, as a reader pastes them.
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { getRepoRoot } from "./test-git.js";

const ROOT = getRepoRoot();
const CLI = path.join(ROOT, "dist/cli/index.js");
const EMAIL = "planner@example.org";

const blocks = (page: string): string[] => [...fs.readFileSync(path.join(ROOT, page), "utf8").matchAll(/^```bash\n([\s\S]*?)^```$/gm)].map((m) => m[1]!);

/** A new repository and a shell whose `gantry` is this build and whose `npm install -g` does nothing. */
function reader(): { root: string; paste: (script: string, stdin?: string) => { status: number | null; out: string; stdout: string } } {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "og-docs-")));
  const [root, bin] = [path.join(tmp, "my-app"), path.join(tmp, "bin")];
  fs.mkdirSync(root);
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, "gantry"), `#!/bin/sh\nexec "${process.execPath}" "${CLI}" "$@"\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, "npm"), `#!/bin/sh\n[ "$1 $2" = "install -g" ] || { echo "npm $*: not in this test" >&2; exit 1; }\n`, { mode: 0o755 });
  const kept = Object.entries(process.env).filter(([k]) => !/^(GIT_|GANTRY_|npm_|NODE_)/i.test(k));
  const env = { ...Object.fromEntries(kept), PATH: [bin, path.dirname(process.execPath), "/usr/bin", "/bin"].join(path.delimiter), GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: os.devNull, NO_COLOR: "1" };
  const paste = (script: string) => {
    const r = spawnSync("bash", ["-e", "-c", script], { cwd: root, env, encoding: "utf8", timeout: 120_000 });
    return { status: r.status, stdout: r.stdout, out: r.stdout + r.stderr };
  };
  const init = paste(`git init -qb main && git config user.email ${EMAIL} && git config user.name Planner && git config commit.gpgsign false`);
  assert.equal(init.status, 0, init.out);
  return { root, paste };
}

test("docs: every command of 'Your first mission' works in a new repository", () => {
  const { root, paste } = reader();
  const scripts = blocks("docs/start/first-mission.md");
  assert.equal(scripts.length, 7, "a new block needs a look at what this test expects of it");
  const outs = scripts.map((script) => {
    const r = paste(script);
    // The question comes with exit 2, as the page says; everything else passes.
    assert.equal(r.status, script.startsWith("gantry interrogate") ? 2 : 0, `${script}\n${r.out}`);
    return r.out;
  });
  const answers = JSON.parse(fs.readFileSync(path.join(root, ".gitagent/tmp/answers.json"), "utf8")) as { finding_id: string; question: string; hypothesis: string }[];
  for (const printed of [answers[0]!.finding_id, answers[0]!.question, answers[0]!.hypothesis]) assert.ok(outs[1]!.includes(printed), `${printed} is what interrogate prints: ${outs[1]!}`);
  assert.equal(outs[6]!.trim().split("\n").length, 3, "plan, work and record");
  assert.equal(paste("git status --porcelain").out, "", "nothing is left over, the pin included");

  // The check a pull request gets, and what the page says about the shell and about a change after the record.
  const ci = paste("gantry ci verify-missions --base HEAD~3 --head HEAD");
  assert.equal(ci.status, 0, ci.out);
  assert.match(paste('eval "$(gantry runtime env)"; echo "$GANTRY_MSN_ID"').stdout, /^MSN-0001$/m);
  const late = paste('echo "export const late = 1;" > src/lib/late.mjs; git add src; git commit -qm "[MSN-0001] late"; gantry verify');
  assert.match(late.out, /GXT_RUN_RECORD_STALE/);
});

test("docs: legislate prints the answers to complete, and refuses a mission no command would accept", () => {
  const { root, paste } = reader();
  assert.equal(paste("gantry init --yes --no-ci").status, 0);
  const legislate = (extra = "") => paste(`gantry legislate "First change" --msn MSN-0001 --skill-key logic --gate-command "node --test" ${extra}`);
  const file = path.join(root, "answers.json");
  let asked = legislate();
  for (let i = 0; i < 2; i++) {
    assert.equal(asked.status, 2, asked.out);
    const draft = asked.out.slice(asked.out.indexOf("\n[") + 1);
    fs.writeFileSync(file, draft);
    const unchanged = legislate("--interrogation-file answers.json");
    assert.equal(unchanged.status, 2, "the draft itself is no answer");
    fs.writeFileSync(file, draft.replaceAll("PENDING_OPERATOR_RESPONSE", "yes, tests only"));
    asked = legislate("--interrogation-file answers.json");
  }
  assert.match(asked.out, /adr_refs/, "ADR-NNNN is no decision record");
  assert.deepEqual(fs.readdirSync(path.join(root, ".gitagent/missions")).filter((f) => f.startsWith("MSN-")), []);
  fs.writeFileSync(file, fs.readFileSync(file, "utf8").replaceAll("ADR-NNNN", "ADR-0001"));
  const written = legislate("--interrogation-file answers.json");
  assert.equal(written.status, 0, written.out);
});

test("docs: verify --record writes nothing when HEAD moved while the gate ran", () => {
  const { root, paste } = reader();
  const setup = paste(`gantry init --yes --no-ci && gantry planner set ${EMAIL} && printf 'msn_id: MSN-0001\\nskill_key: logic\\ngate_command: git commit -q --allow-empty -m moved\\ntrace_rows: []\\n' > .gitagent/missions/MSN-0001.move.yaml && git add -A && git commit -qm "[MSN-0001] plan"`);
  assert.equal(setup.status, 0, setup.out);
  const r = paste("gantry verify --mission .gitagent/missions/MSN-0001.move.yaml --record");
  assert.notEqual(r.status, 0);
  assert.match(r.out, /HEAD moved while the checks ran/);
  assert.equal(fs.existsSync(path.join(root, ".gitagent/runs/MSN-0001.json")), false);
});

test("docs: gantry init writes every file its own instructions send an agent to", () => {
  const { root, paste } = reader();
  const init = paste("gantry init --yes --ides cursor,claude-code,codex-cli,opencode,junie,antigravity,cline,aider,openhands");
  assert.equal(init.status, 0, init.out);
  const missing: string[] = [];
  for (const file of paste("git ls-files -o --exclude-standard").stdout.trim().split("\n")) {
    for (const [rel] of fs.readFileSync(path.join(root, file), "utf8").matchAll(/(?<!\/blob\/main\/)(?:\.gitagent|docs|scripts)\/[\w./-]+\.(?:md|sh)\b/g)) {
      // The refusal of the shims names this repository's own page, and gantry writes the Aider note later.
      if (rel === "docs/DEVELOPMENT.md" || rel.startsWith(".gitagent/tmp/")) continue;
      if (!fs.existsSync(path.join(root, rel))) missing.push(`${file}: ${rel}`);
    }
  }
  assert.deepEqual([...new Set(missing)], []);
});

test("docs: the upgrade guide works on a 4.1 repository, and a mission that was open meanwhile keeps its approval", () => {
  const { root, paste } = reader();
  const run = (script: string): string => {
    const r = paste(script);
    assert.equal(r.status, 0, `${script}\n${r.out}`);
    return r.out;
  };
  fs.cpSync(path.join(ROOT, "test/fixtures/adopter-4.1.0"), root, { recursive: true });
  // A pin that 4.x let users commit.
  run('mkdir -p .gitagent/missions src/lib && echo ".gitagent/missions/x.yaml" > .gitagent/missions/.active-mission && git add -Af && git commit -qm "gantry 4.1"');
  run(`git switch -qc open && printf 'msn_id: MSN-0001\\nskill_key: logic\\ngate_command: echo OK\\ntrace_rows: []\\n' > .gitagent/missions/MSN-0001.open.yaml && git add -A && git commit -qm "[MSN-0001] plan"`);
  run('echo "export {};" > src/lib/a.mjs && git add -A && git commit -qm "[MSN-0001] work" && git switch -q main && git switch -qc upgrade');

  run('npx() { [ "$1 $2" = "-y @jeger-ai/opengantry@5" ] || return 1; shift 2; gantry "$@"; }\n' + blocks("docs/guides/upgrade-5.md").slice(0, 6).join("\n")); // steps 1 to 6
  assert.equal(run("git status --porcelain"), "");
  assert.equal(run("git ls-files .gitagent/missions/.active-mission"), "", "the pin is no longer tracked");
  for (const check of ["ci verify-missions --base main --head HEAD", "ci msn-range --base main --head HEAD", "perimeter --ci --base-ref main"]) run(`gantry ${check}`);

  run("git switch -q main && git merge -q --no-ff --no-edit upgrade && git update-ref refs/remotes/origin/main main && git switch -q open && git merge -q --no-edit main");
  run('gantry verify --mission .gitagent/missions/MSN-0001.open.yaml --record && git add -A && git commit -qm "[MSN-0001] record"');
  run("gantry ci verify-missions --base main --head HEAD");
});

test("docs: a guide names only scripts that gantry init writes, and --from-intent with its skill", () => {
  const pages = ["README.md", ...fs.readdirSync(path.join(ROOT, "docs"), { recursive: true, encoding: "utf8" }).filter((f) => /^(?:start|concepts|guides|cage)[\\/].*\.md$/.test(f)).map((f) => path.join("docs", f))];
  assert.ok(pages.length > 20);
  for (const page of pages) {
    const text = fs.readFileSync(path.join(ROOT, page), "utf8");
    for (const [script] of text.matchAll(/scripts\/gxt-[\w-]+\.sh/g)) assert.ok(fs.existsSync(path.join(ROOT, "templates", script)), `${page}: ${script}`);
    for (const [command] of text.matchAll(/gantry legislate --from-intent[^`\n]*/g)) assert.match(command, /--skill-key/, `${page}: ${command}`);
  }
});
