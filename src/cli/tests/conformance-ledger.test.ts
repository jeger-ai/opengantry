// MSN-0416 (#400 S1.5, A1.13, G3): scripts/conformance-ledger-check.mjs holds changed goldens to the ledger rows, and
// an invariant case's golden to no change at all.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const SCRIPT = path.join(ROOT, "scripts", "conformance-ledger-check.mjs");
const tmp = mkdtempSync(path.join(os.tmpdir(), "gantry-ledger-"));
after(() => rmSync(tmp, { recursive: true, force: true }));

const CASES = "schema: opengantry.conformance-cases.v1\ncases:\n  - { id: a.case, fixture: x, args: [] }\n  - { id: inv.case, fixture: x, args: [], invariant: true }\n";
const ledger = (rows: string[]) =>
  `# ledger\n\n<!-- conformance-ledger:begin -->\n| case | slice | before | after | reason |\n|---|---|---|---|---|\n${rows.map((r) => `| \`${r}\` | S9.9 | exit 1 | exit 2 | test |\n`).join("")}<!-- conformance-ledger:end -->\n`;

function repo(): { dir: string; write: (rel: string, body: string) => void; run: () => { status: number | null; out: string } } {
  const dir = mkdtempSync(path.join(tmp, "repo-"));
  const env = { ...process.env, GIT_DIR: undefined, GIT_WORK_TREE: undefined, GIT_INDEX_FILE: undefined };
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.email=t@example.invalid", "-c", "user.name=t", "-c", "commit.gpgsign=false", ...args], { cwd: dir, stdio: "pipe", env });
  const write = (rel: string, body: string) => {
    mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    writeFileSync(path.join(dir, rel), body);
  };
  git("init", "-q", "-b", "main");
  write("test/conformance/cases.yaml", CASES);
  write("test/conformance/CHANGES-5.0.md", ledger([]));
  write("test/conformance/golden/a.case.json", '{"exit":1}\n');
  write("test/conformance/golden/inv.case.json", '{"exit":0}\n');
  write("test/conformance/run.test.mjs", "// the harness\n");
  git("add", ".");
  git("commit", "-q", "-m", "base");
  git("checkout", "-q", "-b", "work");
  const run = () => {
    const r = spawnSync(process.execPath, [SCRIPT, "main"], { cwd: dir, encoding: "utf8", env });
    return { status: r.status, out: r.stdout + r.stderr };
  };
  return { dir, write, run };
}

test("no golden change and no new row passes", () => {
  const r = repo().run();
  assert.equal(r.status, 0, r.out);
});

test("a changed golden needs a new ledger row, and with one it passes", () => {
  const { write, run } = repo();
  write("test/conformance/golden/a.case.json", '{"exit":2}\n');
  const without = run();
  assert.equal(without.status, 1);
  assert.match(without.out, /a\.case: golden changed without a row/);
  write("test/conformance/CHANGES-5.0.md", ledger(["a.case"]));
  assert.equal(run().status, 0);
});

test("a new row without a changed golden fails", () => {
  const { write, run } = repo();
  write("test/conformance/CHANGES-5.0.md", ledger(["a.case"]));
  const r = run();
  assert.equal(r.status, 1);
  assert.match(r.out, /gained a row, but its golden did not change/);
});

test("a row for a case that is new since the base passes; a row for a case without a golden fails (MSN-0498)", () => {
  const { write, run } = repo();
  write("test/conformance/golden/new.case.json", '{"exit":2}\n');
  write("test/conformance/CHANGES-5.0.md", ledger(["new.case", "new.case"]));
  assert.equal(run().status, 0, "added in one slice of a release branch and changed in two later ones");
  write("test/conformance/CHANGES-5.0.md", ledger(["new.case", "no.such.case"]));
  const r = run();
  assert.equal(r.status, 1);
  assert.match(r.out, /no\.such\.case: .* gained a row, but its golden did not change/);
  assert.doesNotMatch(r.out, /new\.case: /);
});

test("an invariant case's golden may not change, even with a row or with its tag removed now", () => {
  const { write, run } = repo();
  write("test/conformance/golden/inv.case.json", '{"exit":1}\n');
  write("test/conformance/CHANGES-5.0.md", ledger(["inv.case"]));
  assert.match(run().out, /inv\.case: an invariant case's golden changed/);
  write("test/conformance/cases.yaml", CASES.replace(", invariant: true", ""));
  const untagged = run();
  assert.equal(untagged.status, 1);
  assert.match(untagged.out, /inv\.case: an invariant case's golden changed/);
});

test("a deleted golden counts as changed; a new case's golden does not", () => {
  const { dir, write, run } = repo();
  write("test/conformance/golden/new.case.json", '{"exit":0}\n');
  assert.equal(run().status, 0);
  unlinkSync(path.join(dir, "test/conformance/golden/a.case.json"));
  assert.match(run().out, /a\.case: golden changed without a row/);
});

test("a ledger without its block, or a row without a case id, is a usage failure", () => {
  const { write, run } = repo();
  write("test/conformance/CHANGES-5.0.md", "# no block\n");
  assert.equal(run().status, 2);
  write("test/conformance/CHANGES-5.0.md", ledger([]).replace("|---|---|---|---|---|\n", "|---|---|---|---|---|\n|  | S9.9 | a | b | c |\n"));
  assert.equal(run().status, 2);
});

test("an invariant case keeps its whole entry: a skip, other args, a new normalizer or removal fails", () => {
  for (const edit of [
    (c: string) => c.replace("{ id: inv.case, fixture: x, args: [], invariant: true }", '{ id: inv.case, fixture: x, args: [], invariant: true, skip: "flaky" }'),
    (c: string) => c.replace("{ id: inv.case, fixture: x, args: [], invariant: true }", "{ id: inv.case, fixture: x, args: [--other], invariant: true }"),
    (c: string) => c.replace("{ id: inv.case, fixture: x, args: [], invariant: true }", '{ id: inv.case, fixture: x, args: [], invariant: true, normalize: [{ pattern: ".*" }] }'),
    (c: string) => c.replace("  - { id: inv.case, fixture: x, args: [], invariant: true }\n", ""),
  ]) {
    const { write, run } = repo();
    write("test/conformance/cases.yaml", edit(CASES));
    const r = run();
    assert.equal(r.status, 1, r.out);
    assert.match(r.out, /inv\.case: an invariant case( was removed|'s entry in .* changed)/);
  }
  const { write, run } = repo();
  write("test/conformance/cases.yaml", CASES.replace("{ id: inv.case, fixture: x, args: [], invariant: true }", "{ invariant: true, args: [], fixture: x, id: inv.case }"));
  assert.equal(run().status, 0, "key order alone is no change");
});

test("a harness change needs a `harness` row, and a `harness` row needs a harness change", () => {
  const { write, run } = repo();
  write("test/conformance/run.test.mjs", "// changed normalizers\n");
  const without = run();
  assert.equal(without.status, 1);
  assert.match(without.out, /the conformance harness changed .* without a `harness` row/);
  write("test/conformance/CHANGES-5.0.md", ledger(["harness"]));
  assert.equal(run().status, 0);
  const other = repo();
  other.write("test/conformance/CHANGES-5.0.md", ledger(["harness"]));
  assert.match(other.run().out, /harness: .* gained a row, but the harness did not change/);
});

test("a case may change again in a later slice: rows count as a multiset", () => {
  const { dir, write, run } = repo();
  write("test/conformance/golden/a.case.json", '{"exit":2}\n');
  write("test/conformance/CHANGES-5.0.md", ledger(["a.case"]));
  const env = { ...process.env, GIT_DIR: undefined, GIT_WORK_TREE: undefined, GIT_INDEX_FILE: undefined };
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.email=t@example.invalid", "-c", "user.name=t", "-c", "commit.gpgsign=false", ...args], { cwd: dir, stdio: "pipe", env });
  git("add", ".");
  git("commit", "-q", "-m", "first slice");
  git("branch", "-f", "main", "HEAD");
  write("test/conformance/golden/a.case.json", '{"exit":3}\n');
  assert.match(run().out, /a\.case: golden changed without a row/);
  write("test/conformance/CHANGES-5.0.md", ledger(["a.case", "a.case"]));
  assert.equal(run().status, 0);
});
