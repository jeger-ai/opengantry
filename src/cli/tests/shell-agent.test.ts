// MSN-0417: scripts/gxt-shell-agent.sh passes trailing arguments to the agent (its usage line: `<agent> [mission.yaml]
// [--] [agent args...]`); before, they replaced the agent and the first one ran as a program.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const SCRIPT = "scripts/gxt-shell-agent.sh";
const tmp = mkdtempSync(path.join(os.tmpdir(), "gantry-shell-agent-"));
after(() => rmSync(tmp, { recursive: true, force: true }));

/** A repository with the script beside a stub runtime env (it records its argument) and a fake `codex` that prints argv. */
function setup(): { repo: string; run: (...args: string[]) => { status: number | null; argv: string[] | null; mission: string } } {
  const repo = mkdtempSync(path.join(tmp, "repo-"));
  const env = { ...process.env, GIT_DIR: undefined, GIT_WORK_TREE: undefined };
  execFileSync("git", ["init", "-q"], { cwd: repo, env, stdio: "pipe" });
  mkdirSync(path.join(repo, "scripts"));
  copyFileSync(path.join(ROOT, SCRIPT), path.join(repo, SCRIPT));
  writeFileSync(path.join(repo, "scripts", "gxt-runtime-env.sh"), 'printf "%s" "${1:-}" > .mission-arg\n');
  const bin = path.join(repo, "bin");
  mkdirSync(bin);
  writeFileSync(path.join(bin, "codex"), `#!${process.execPath}\nconsole.log(JSON.stringify(process.argv.slice(2)));\n`);
  chmodSync(path.join(bin, "codex"), 0o755);
  const run = (...args: string[]) => {
    const r = spawnSync("bash", [SCRIPT, ...args], { cwd: repo, encoding: "utf8", env: { ...env, PATH: `${bin}:${process.env.PATH ?? ""}` } });
    let mission = "";
    try {
      mission = readFileSync(path.join(repo, ".mission-arg"), "utf8");
    } catch {
      // the stub did not run
    }
    return { status: r.status, argv: r.status === 0 ? (JSON.parse(r.stdout.trim()) as string[]) : null, mission };
  };
  return { repo, run };
}

test("gxt-shell-agent: trailing arguments go to the agent, after `--` or without it", () => {
  const { run } = setup();
  assert.deepEqual(run("codex"), { status: 0, argv: [], mission: "" });
  assert.deepEqual(run("codex", "--", "--model", "x", "a b"), { status: 0, argv: ["--model", "x", "a b"], mission: "" });
  assert.deepEqual(run("codex", "exec", "task"), { status: 0, argv: ["exec", "task"], mission: "" });
});

test("gxt-shell-agent: a mission file goes to the runtime env, the rest to the agent", () => {
  const { run } = setup();
  assert.deepEqual(run("codex", ".gitagent/missions/MSN-0001.x.yaml", "--", "--help"), { status: 0, argv: ["--help"], mission: ".gitagent/missions/MSN-0001.x.yaml" });
});

test("gxt-shell-agent: the script and its template are byte-identical", () => {
  assert.equal(readFileSync(path.join(ROOT, "templates", SCRIPT), "utf8"), readFileSync(path.join(ROOT, SCRIPT), "utf8"));
});
