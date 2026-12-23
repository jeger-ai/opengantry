/**
 * MSN-0493 (#400 S6.6, A6.7, G13): scripts/cli-callers-check.mjs holds every gantry call in hooks, scripts, workflows,
 * templates, docs and examples to the commands and flags that exist, without running one.
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { getRepoRoot } from "./test-git.js";

const ROOT = getRepoRoot();

function check(...args: string[]): { status: number | null; out: string } {
  const r = spawnSync(process.execPath, [path.join(ROOT, "scripts", "cli-callers-check.mjs"), ...args], { cwd: ROOT, encoding: "utf8" });
  return { status: r.status, out: `${r.stdout}${r.stderr}` };
}

function repository(files: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "og-callers-"));
  assert.equal(spawnSync("git", ["init", "-q", dir]).status, 0);
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), text);
  }
  return dir;
}

test("G13: every gantry call in this repository parses with the current commands", () => {
  const r = check();
  assert.equal(r.status, 0, r.out);
  assert.ok(Number(/OK \((\d+) calls\)/.exec(r.out)?.[1]) > 700, r.out);
});

test("the check names an unknown command, an unknown flag and a cage command without --, in every kind of caller", () => {
  const dir = repository({
    "docs/a.md": "Run `gantry mcp doctor`.\n\n```bash\ngantry verify \\\n  --mission m.yaml --fuzzy   # why\n```\n",
    "run.sh": "#!/bin/sh\n# gantry nonsense in a comment\nif ! gantry verifi --ci; then exit 1; fi\n",
    ".github/workflows/ci.yml": "jobs:\n  a:\n    steps:\n      - run: npx -y @jeger-ai/opengantry@5 upgrade --stagee\n",
    "README.md": "`gantry-cage npm test` and `npx -y @jeger-ai/opengantry-cage --no-such -- ls` and `gantry-verify --bad`\n",
    ".githooks/pre-commit": 'exec "$_gxt_gantry" hok pre-commit\n',
  });
  const r = check("--root", dir);
  assert.equal(r.status, 1);
  const reported = r.out.split("\n").filter((l) => /^\S+:\d+: /.test(l)).sort();
  assert.deepEqual(reported, [
    ".githooks/pre-commit:1: gantry hok pre-commit",
    ".github/workflows/ci.yml:4: gantry upgrade --stagee",
    "README.md:1: gantry-cage --no-such -- ls",
    "README.md:1: gantry-cage npm test",
    "README.md:1: gantry-verify --bad",
    "docs/a.md:1: gantry mcp doctor",
    "docs/a.md:4: gantry verify --mission m.yaml --fuzzy",
    "run.sh:3: gantry verifi --ci",
  ]);
});

test("placeholders, optional parts, missing arguments and quoted commands are no problem; records are not read", () => {
  const dir = repository({
    "a.md": [
      "`gantry hook <name>` `gantry legislate` `gantry cage check --base <ref> [--head <ref>] [--json]` `gantry verify --mission …`",
      "`npm run gantry -- verify --ci` `gantry --audience planner verify`",
      "```json",
      '{ "command": "gantry-cage read-guard" }]',
      "```",
    ].join("\n"),
    "w.yml": 'steps:\n  - run: gantry cage check --base ${{ github.event.pull_request.base.sha }} --json\n  - run: gantry hook "$hook" "$@"\n',
    "docs/CHANGELOG.md": "`gantry gone`\n",
    "docs/archive/old.md": "`gantry gone`\n",
  });
  const r = check("--root", dir);
  assert.equal(r.status, 0, r.out);
  assert.match(r.out, /OK \(9 calls\)/);
});

test("an allowed text passes, and an entry that nothing needs fails", () => {
  const files = { "a.md": "`gantry scan` was removed; `gantry scanner` never existed\n", "scripts/cli-callers.allow": "# comment\ngantry scan :: removed\n" };
  const r = check("--root", repository(files));
  assert.equal(r.status, 1);
  assert.doesNotMatch(r.out, /gantry scan\n/);
  assert.match(r.out, /a\.md:1: gantry scanner/);
  const unused = check("--root", repository({ ...files, "a.md": "`gantry doctor`\n" }));
  assert.equal(unused.status, 1);
  assert.match(unused.out, /"gantry scan" matches no failing call any more/);
});

test("--also reads the string literals of another repository's sources", () => {
  const also = repository({ "src/gate.ts": 'const hint = "run gantry verify --contrat x";\nconst ok = `gantry doctor --json`;\n' });
  const r = check("--also", also);
  assert.equal(r.status, 1);
  assert.match(r.out, /src\/gate\.ts:1: gantry verify --contrat x/);
  assert.match(r.out, /1 problem\(s\)/);
});
