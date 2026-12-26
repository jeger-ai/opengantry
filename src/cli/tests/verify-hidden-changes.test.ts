// MSN-0503: what a change can hide from verify.yaml. Every case has a twin that shows the rule itself still works.
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { VerifyLive } from "#verify/live.js";
import { FsService } from "#git/services.js";
import { Effect } from "effect";
import { runTest } from "#core/testing/run-test.js";
import { extractImportSites } from "#core/import-scanner.js";
import { checkVerifyResult, runVerifyContract, type VerifyContractResult } from "#verify/run.js";
import { countTestSignals } from "#verify/test-integrity.js";

const ENV = { ...process.env, GIT_AUTHOR_NAME: "x", GIT_AUTHOR_EMAIL: "a@example.org", GIT_COMMITTER_NAME: "x", GIT_COMMITTER_EMAIL: "c@example.org" };

class Repo {
  readonly root = fs.mkdtempSync(path.join(os.tmpdir(), "og-hidden-"));
  constructor(contract: string, files: Record<string, string | Buffer> = {}) {
    this.git("init", "-qb", "main");
    this.commit({ "verify.yaml": `schema: opengantry.verify.v1\n${contract}`, ...files });
    this.git("switch", "-qc", "pr");
  }
  git(...args: string[]): string {
    return execFileSync("git", ["-c", "commit.gpgsign=false", ...args], { cwd: this.root, encoding: "utf8", env: ENV, stdio: ["ignore", "pipe", "pipe"] }).trim();
  }
  write(files: Record<string, string | Buffer>): void {
    for (const [rel, body] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(this.root, rel)), { recursive: true });
      fs.writeFileSync(path.join(this.root, rel), body);
    }
  }
  commit(files: Record<string, string | Buffer>, when = "2026-12-01T00:00:00Z"): void {
    this.write(files);
    this.git("add", "-A");
    execFileSync("git", ["-c", "commit.gpgsign=false", "commit", "-qm", "x"], { cwd: this.root, env: { ...ENV, GIT_COMMITTER_DATE: when, GIT_AUTHOR_DATE: when }, stdio: "pipe" });
  }
  verify(mode: "full" | "worktree" = "full"): Promise<VerifyContractResult> {
    return runTest(runVerifyContract({ cwd: this.root, base: "main", mode }), VerifyLive);
  }
}

const NO_EVAL = 'size: {max_added_lines: 20}\nrules: [{name: no eval, files: ["src/**", "*x.ts"], forbid: "eval\\\\("}]\n';
const LONG = `eval(1)\n${"x\n".repeat(39)}`;

test("no line of a change is hidden: attributes, NUL bytes, a sparse checkout, a name like a pathspec", async () => {
  const seen = async (r: Repo, file: string, mode: "full" | "worktree" = "full"): Promise<void> => {
    const v = await r.verify(mode);
    assert.equal(v.size.added >= 40, true, `${file}: ${String(v.size.added)} lines`);
    assert.deepEqual(v.rules[0]!.violations, [{ file, line: 1 }]);
    assert.equal(v.status, "fail");
  };
  const plain = new Repo(NO_EVAL);
  plain.commit({ "src/a.ts": LONG });
  await seen(plain, "src/a.ts");

  const attributes = new Repo(NO_EVAL);
  attributes.commit({ "src/a.ts": LONG, ".gitattributes": "*.ts -diff\n" });
  await seen(attributes, "src/a.ts");
  await seen(attributes, "src/a.ts", "worktree");

  const nul = new Repo(NO_EVAL);
  nul.commit({ "src/a.ts": `${LONG}// \0\n` });
  await seen(nul, "src/a.ts");

  const sparse = new Repo(NO_EVAL);
  sparse.commit({ "src/a.ts": LONG, "docs/x.md": "x\n" });
  sparse.git("sparse-checkout", "set", "docs");
  assert.equal(fs.existsSync(path.join(sparse.root, "src/a.ts")), false);
  await seen(sparse, "src/a.ts");

  const pathspec = new Repo(NO_EVAL);
  pathspec.commit({ ":(top)x.ts": LONG });
  await seen(pathspec, ":(top)x.ts");
});

test("images and archives still count no lines, and a new link that leads nowhere is no error", async () => {
  const r = new Repo(NO_EVAL);
  r.commit({ "public/logo.png": Buffer.from([0x89, 0x50, 0, ...Array<number>(200).fill(10)]), "src/ok.ts": "ok()\n" });
  const v = await r.verify();
  assert.equal(v.size.added, 1);
  assert.equal(v.status, "pass", v.problems.join("\n"));
  fs.symlinkSync("nowhere", path.join(r.root, "src/link"));
  assert.equal((await r.verify("worktree")).status, "pass");
});

test("a line is the same line whatever ends it: \\n, \\r\\n or \\r (MSN-0523)", async () => {
  const rules = 'rules: [{name: end, files: ["*.js"], forbid: "debugger;$"}, {name: start, files: ["*.js"], forbid: "^evil"}, {name: blank, files: ["*.md"], forbid: "^$"}, {name: cr, files: ["*.txt"], forbid: "\\r$"}]\n';
  const found = async (body: string, file = "a.js"): Promise<string[]> => {
    const r = new Repo(rules);
    r.commit({ [file]: body });
    return (await r.verify()).rules.filter((x) => x.violations.length > 0).map((x) => `${x.name}:${x.violations.map((v) => v.line).join(",")}`);
  };
  for (const end of ["\n", "\r\n", "\r"]) assert.deepEqual(await found(`a();${end}debugger;${end}evil();${end}`), end === "\r" ? ["end:1", "start:1"] : ["end:2", "start:3"], JSON.stringify(end));
  assert.deepEqual(await found("debugger; // later\r\nnot evil\r\n"), []);
  // The end of a line is no empty line, and a rule may still ask for the carriage return itself.
  assert.deepEqual(await found("one\r\ntwo\r\n", "a.md"), []);
  assert.deepEqual(await found("one\r\n\r\n", "a.md"), ["blank:2"]);
  assert.deepEqual([await found("one\r\n", "a.txt"), await found("one\n", "a.txt")], [["cr:1"], []]);
});

test("a route with brackets is judged for its own lines, not for its neighbour's", async () => {
  const r = new Repo('size: {max_added_lines: 1, exclude: ["pages/i.ts"]}\nrules: [{name: no debug, files: ["pages/*id*.ts"], forbid: "console.log"}]\n');
  r.commit({ "pages/[id].ts": "export const page = 1;\n", "pages/i.ts": 'console.log("debug");\n' });
  const v = await r.verify();
  assert.equal(v.status, "pass", v.problems.join("\n"));
  assert.equal(v.size.added, 1);
});

test("tests are compared with the commit the change started from, not with what main gained since", async () => {
  const r = new Repo('tests: {files: ["*.test.js"]}\n', { "a.test.js": `assert(a);\n${"\n".repeat(8)}` });
  r.commit({ "a.test.js": `// clarify a\nassert(a);\n${"\n".repeat(8)}` });
  r.git("switch", "-q", "main");
  r.commit({ "a.test.js": `assert(a);\n${"\n".repeat(8)}assert(b);\n` });
  r.git("switch", "-q", "pr");
  const v = await r.verify();
  assert.equal(v.status, "pass", v.problems.join("\n"));
  r.commit({ "a.test.js": "// gone\n" });
  assert.match((await r.verify()).problems.join("\n"), /went down \(1 -> 0/);
});

test("several merge bases refuse, so a merge cannot undo a fix on main with an empty change", async () => {
  const r = new Repo('scope: {forbidden_paths: ["src/auth.ts"]}\n', { "src/auth.ts": "check = false\n", "n.txt": "0\n" });
  r.commit({ "src/other.ts": "1\n" }, "2026-12-03T00:00:00Z");
  r.git("switch", "-q", "main");
  r.commit({ "src/auth.ts": "check = true\n" }, "2026-12-02T00:00:00Z");
  const [fix, work] = [r.git("rev-parse", "main"), r.git("rev-parse", "pr")];
  r.git("merge", "-q", "--no-edit", work);
  r.git("switch", "-q", "pr");
  r.git("merge", "-q", "--no-commit", "--no-ff", fix);
  r.git("checkout", work, "--", "src/auth.ts");
  r.commit({});
  await assert.rejects(r.verify(), /have 2 merge bases/);
  r.git("merge", "-q", "--no-edit", "main");
  assert.match((await r.verify()).problems.join("\n"), /forbidden path\(s\) changed: src\/auth\.ts/);
});

test("import rules see every form of an import, once and on its line", () => {
  const forms = [
    'import $ from "jquery"', 'import { $x } from "jquery"', 'import d, { $b } from "jquery"', 'export { $ } from "jquery"', 'import x from"jquery"', 'import{x}from"jquery"',
    'import { default as é } from "jquery"', 'import * as $ from "jquery"', 'export * from "jquery"', 'export*as q from"jquery"', 'import type { A } from "jquery"', 'import type from "jquery"',
    'import { "}" as x } from "jquery"', 'import {\n  a,\n  b,\n} from "jquery"', 'import "jquery"', 'import x from /* c */ "jquery"', 'import j from "jquery" with { type: "json" }',
    'const r = /[/*]/; const q = require("jquery")', 'const r = /"/; import x from "jquery"', "const half = a / 2; // it's\nimport x from \"jquery\"",
  ];
  for (const form of forms) assert.deepEqual(extractImportSites(form).map((s) => s.spec), ["jquery"], form);
  const mixed = 'import.meta.env.X\nexport interface A { a: string }\nimport x from "b"\nexport type B = { from: string }\n// import y from "c"\nconst s = `import z from`;\n';
  assert.deepEqual(extractImportSites(mixed).map((s) => [s.kind, s.spec, s.line]), [["static", "b", 3]]);
  for (const text of ["import {", "export {", "= /[", 'import { a "']) {
    const start = performance.now();
    extractImportSites(text.repeat(40_000));
    assert.ok(performance.now() - start < 5000, `${text}: ${String(performance.now() - start)} ms`);
  }
});

test("the usual ways to skip a test count as markers", () => {
  const markers = (text: string, lang: "js" | "py"): number => countTestSignals(text, lang).markers;
  for (const js of ['test("a", { skip: "later" }, f)', "t.skip()", "test.skipIf(true)(f)", "test.skip.each([1])(f)", "test.fails(f)", "test.fixme(f)", "it.todo(`x`)"]) assert.equal(markers(js, "js"), 1, js);
  for (const py of ["pytestmark = pytest.mark.skip(reason='x')", "@pytest.mark.skip", "raise unittest.SkipTest('x')", "    self.skipTest('x')", "pytest.importorskip('x')", "__test__ = False"]) assert.equal(markers(py, "py"), 1, py);
  assert.equal(markers('test("skip: a list", f); const only = 1; opts = { skip: false }; list.skip(3)', "js"), 0);
  assert.equal(markers("def test_skip_list(): assert skip(1) == 2\n", "py"), 0);
});

test("a contract with a byte order mark has one digest, and files that hold null are refused as input", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "og-bom-"));
  const bytes = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("schema: opengantry.verify.v1\nbase: main\nsize: {max_added_lines: 5}\n")]);
  fs.writeFileSync(path.join(dir, "verify.yaml"), bytes);
  fs.writeFileSync(path.join(dir, "null.json"), "null\n");
  const r = new Repo("size: {max_added_lines: 5}\n");
  const contract = path.join(dir, "verify.yaml");
  const v = await runTest(runVerifyContract({ cwd: r.root, contract }), VerifyLive);
  assert.equal(v.contract.sha256, createHash("sha256").update(bytes).digest("hex"));
  assert.equal(await runTest(Effect.flatMap(Effect.service(FsService), (f) => f.readText(contract)), VerifyLive), bytes.toString("utf8"));
  await assert.rejects(runTest(runVerifyContract({ cwd: r.root, contract, baselineFile: path.join(dir, "null.json") }), VerifyLive), /null\.json is not a JSON object/);
  await assert.rejects(runTest(checkVerifyResult(path.join(dir, "null.json"), { cwd: r.root, contract }), VerifyLive), /cannot read result .*not a JSON object/);
});
