// MSN-0546: macOS opens one file by its name in upper and lower case. The cage's rules cover both; what allows something is exact.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { gitChildEnv } from "#git/git-env.js";
import { getRepoRoot } from "./test-git.js";

const CLI = path.join(getRepoRoot(), "dist", "cli", "index.js");
const POSIX_ONLY = { skip: process.platform === "win32" };
/** Whether the disk the tests use opens one file by both cases: macOS does, unless it was set up otherwise. */
const ONE_FILE = ((dir) => (fs.writeFileSync(path.join(dir, "a"), ""), fs.existsSync(path.join(dir, "A"))))(fs.mkdtempSync(path.join(os.tmpdir(), "og-any-case-disk-")));
const MAC_ONLY = { skip: process.platform === "darwin" && ONE_FILE ? false : "only macOS opens one file by both" };
const IDENT = "-c user.name=x -c user.email=x@example.org -c commit.gpgsign=false";
const git = (cwd: string, ...args: string[]): string => {
  const r = spawnSync("git", [...IDENT.split(" "), ...args], { cwd, env: gitChildEnv(), encoding: "utf8" });
  assert.equal(r.status, 0, `git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout;
};
function repo(files: Record<string, string>): string {
  const dest = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "og-any-case-")));
  for (const [rel, text] of Object.entries({ "a.txt": "x\n", ...files })) {
    fs.mkdirSync(path.dirname(path.join(dest, rel)), { recursive: true });
    fs.writeFileSync(path.join(dest, rel), text);
  }
  git(dest, "init", "-q", "-b", "main");
  git(dest, "add", "-A");
  git(dest, "commit", "-qm", "base");
  return dest;
}
interface Change {
  path: string;
  kind: string;
  rule: string;
  outcome: string;
}
/** `gantry cage <flags> -- sh -c <script>`, not waiting in place, so that the cases run side by side. */
async function cage(dest: string, script: string, ...flags: string[]) {
  const child = spawn(process.execPath, [CLI, "cage", "--json", ...flags, "--", "sh", "-c", script], { cwd: dest, env: gitChildEnv(), stdio: ["ignore", "pipe", "pipe"] });
  const said = { stdout: "", stderr: "" };
  for (const out of ["stdout", "stderr"] as const) child[out].setEncoding("utf8").on("data", (part: string) => (said[out] += part));
  const status = await new Promise<number | null>((resolve, reject) => child.once("error", reject).once("close", resolve));
  assert.notEqual(said.stdout, "", said.stderr);
  return { status, changes: (JSON.parse(said.stdout) as { changes: Change[] }).changes, said: said.stdout + said.stderr };
}
const make = (file: string): string => `mkdir -p "$(dirname '${file}')"; echo NEW > '${file}'`;

const OWN = 'protect:\n  - glob: "**/*.pem"\n  - path: "infra/prod"\n';
const RULES: [rule: string, file: string, files?: Record<string, string>, flags?: string[]][] = [
  ["secrets", ".ENV"], ["secrets", "app/.Env.local"], ["secrets", ".ENV.example"],
  ["runner_config", "Vitest.config.ts"], ["runner_config", "sub/CONFTEST.py"], ["runner_config", "vite\u017ft.config.ts"],
  ["ci_config", ".GitHub/workflows/x.yml"], ["ci_config", ".GitLab-CI.yml"], ["cage_config", ".Cage.yaml"],
  ["dependency_manifest", "Package.json", {}, ["--lock-deps"]], ["lockfile", "Yarn.lock", {}, ["--lock-deps"]],
  ["cage_protect", "keys/a.PEM", { ".cage.yaml": OWN }], ["cage_protect", "Infra/prod/x", { ".cage.yaml": OWN }],
];

test("a rule undoes a new file whatever the case of its name", POSIX_ONLY, async () => {
  await Promise.all(RULES.map(async ([rule, file, files, flags]) => {
    const dest = repo(files ?? {});
    const r = await cage(dest, make(file), "--no-watch", ...(flags ?? []));
    assert.deepEqual([r.status, r.changes.map((c) => [c.path, c.kind, c.rule, c.outcome])], [3, [[file, "added", rule, "removed"]]], `${file} ${r.said}`);
    assert.equal(fs.existsSync(path.join(dest, file)), false);
  }));
});

test("a path rule holds where the scan does not look: every spelling that is there, a file and a folder", POSIX_ONLY, async () => {
  await Promise.all(["node_modules/keys/a.pem", "node_modules/keys"].map(async (entry) => {
    const dest = repo({ ".cage.yaml": `protect:\n  - path: "${entry}"\n`, "node_modules/Keys/A.pem": "OLD\n", ...(ONE_FILE ? {} : { "node_modules/keys/a.pem": "OLD\n" }) });
    const r = await cage(dest, "for f in node_modules/[Kk]eys/[Aa].pem; do echo NEW > \"$f\"; done", "--no-watch");
    assert.deepEqual([r.status, r.changes.map((c) => [c.path, c.outcome]).sort()], [3, [["node_modules/Keys/A.pem", "reverted"], ...(ONE_FILE ? [] : [["node_modules/keys/a.pem", "reverted"]])]], r.said);
  }));
});

test("a path target that was not there is removed, also from a folder that cannot be listed", { skip: process.platform === "win32" || process.getuid?.() === 0 }, async () => {
  const dest = repo({ ".cage.yaml": 'protect:\n  - path: "node_modules/keys/a.pem"\n', "node_modules/keys/b.txt": "OLD\n" });
  const keys = path.join(dest, "node_modules/keys");
  fs.chmodSync(keys, 0o333);
  const r = await cage(dest, "echo NEW > node_modules/keys/a.pem", "--no-watch");
  fs.chmodSync(keys, 0o755);
  assert.deepEqual([r.status, r.changes.map((c) => [c.path, c.kind, c.outcome])], [3, [["node_modules/keys/a.pem", "added", "removed"]]], r.said);
  assert.deepEqual(fs.readdirSync(keys), ["b.txt"]);
});

test("live restore, cage check and the push guard say the same", POSIX_ONLY, async () => {
  const live = await cage(repo({ "Vitest.config.ts": "OLD\n" }), "echo NEW > Vitest.config.ts; for i in $(seq 200); do [ \"$(cat Vitest.config.ts)\" = OLD ] && exit 7; sleep 0.1; done");
  assert.match(live.said, /"command_exit_code": 7/, "restored while the command ran");
  const dest = repo({});
  const remote = fs.mkdtempSync(path.join(os.tmpdir(), "og-any-case-remote-"));
  git(remote, "init", "-q", "--bare");
  git(dest, "remote", "add", "origin", remote);
  git(dest, "push", "-q", "origin", "main");
  const push = await cage(dest, `${make("Vitest.config.ts")}; git add -A && git ${IDENT} commit -qm w && git push -q origin HEAD:main; echo pushed=$? >&2`, "--no-watch");
  assert.match(push.said, /push refused: outgoing commits change protected paths: Vitest\.config\.ts \(runner_config\)[^]*pushed=1/);
  const check = spawnSync(process.execPath, [CLI, "cage", "check", "--base", "origin/main"], { cwd: dest, encoding: "utf8", env: gitChildEnv() });
  assert.notEqual(check.status, 0);
  assert.match(check.stdout + check.stderr, /Vitest\.config\.ts/);
});

test("what allows something takes the spelling it names", { skip: ONE_FILE && "both spellings are one file here" }, async () => {
  const cases: [status: number, file: string, flags: string[]][] = [
    [0, "src/a.ts", ["--allow-only", "src/**"]], [3, "SRC/a.ts", ["--allow-only", "src/**"]],
    [0, "src/a.ts", ["--allow-new", "src"]], [3, "SRC/a.ts", ["--allow-new", "src"]],
    [0, ".env", ["--allow-override", ".env"]], [3, ".ENV", ["--allow-override", ".env"]],
    [0, ".env.example", []], [0, "Readme.md", []],
  ];
  await Promise.all(cases.map(async ([status, file, flags]) => {
    const r = await cage(repo({}), make(file), "--no-watch", ...flags);
    assert.equal(r.status, status, `${file} ${flags.join(" ")} ${r.said}`);
  }));
});

test("on macOS both are one file: written or made again in another case, it comes back once", MAC_ONLY, async () => {
  const own = { ".cage.yaml": 'protect:\n  - path: "keys/a.pem"\n' };
  const cases: [file: string, other: string, files: Record<string, string>][] = [
    [".env", ".ENV", {}], ["Vitest.config.ts", "vitest.config.ts", {}], [".GitHub/workflows/x.yml", ".github/workflows/x.yml", {}], ["Keys/A.pem", "keys/a.pem", own],
  ];
  await Promise.all(cases.flatMap(([file, other, files]) => [[], ["--allow-only", "free/**"]].flatMap((flags) => ["", `rm '${other}'; `].map(async (again) => {
    const dest = repo({ ...files, [file]: "OLD\n" });
    fs.chmodSync(path.join(dest, file), 0o664);
    const r = await cage(dest, `${again}echo NEW > '${other}'`, "--no-watch", ...flags);
    const said = `${file} ${flags.join(" ")} ${again}${r.said}`;
    assert.equal(r.status, 3, said);
    assert.deepEqual(r.changes.filter((c) => c.kind !== "added").map((c) => c.path), [file], said);
    assert.equal(fs.readFileSync(path.join(dest, file), "utf8"), "OLD\n", said);
    assert.equal(fs.statSync(path.join(dest, file)).mode & 0o777, 0o664, said);
    const made = path.posix.join(path.dirname(file), path.basename(other));
    assert.deepEqual(r.changes.filter((c) => c.kind === "added").map((c) => c.path), again && made !== file ? [made] : [], said);
    assert.deepEqual(fs.readdirSync(path.dirname(path.join(dest, file))).filter((n) => n.toLowerCase() === path.basename(file).toLowerCase()), [path.basename(file)], `spelled as before: ${said}`);
  }))));
});
