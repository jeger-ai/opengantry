import test from "node:test";
import assert from "node:assert/strict";
import { Effect } from "effect";
import type { SourceTree } from "#verify/imports.js";
import { countTestSignals, evaluateTestIntegrity, type TestIntegrity } from "#verify/test-integrity.js";

type Files = Record<string, string>;

function judge(base: Files, head: Files): TestIntegrity {
  const tree = (files: Files): SourceTree => ({ has: (f) => Effect.succeed(f in files), read: (f) => Effect.succeed(files[f] ?? null) });
  const changed = [...new Set([...Object.keys(base), ...Object.keys(head)])];
  return Effect.runSync(evaluateTestIntegrity({ files: ["**"], allowReduction: [] }, changed, tree(head), tree(base)) as Effect.Effect<TestIntegrity>);
}

const JS = 'describe("math", () => {\n  it("adds", () => {\n    expect(add(1, 2)).toBe(3);\n  });\n});\n';
const PY = "import pytest\n\n\ndef test_adds():\n    assert add(1, 2) == 3\n";
const js = (extra: string): Files => ({ "a.test.ts": JS + extra });
const py = (extra: string): Files => ({ "test_a.py": PY + extra });
const inGroup = (extra: string): Files => ({ "a.test.ts": JS.replace("  });\n});\n", `  });\n${extra}});\n`) });

test("a skip marker on a new test passes, and the result counts it (MSN-0529)", () => {
  const cases: [string, Files, Files, number][] = [
    ["skipIf", js(""), js('test.skipIf(win)("locks", () => {\n  expect(lock()).toBe(1);\n});\n'), 1],
    ["skip in a group", js(""), inGroup('    it.skip("locks", () => {\n      expect(lock()).toBe(1);\n    });\n'), 1],
    ["a title on its own line", js(""), js('test.runIf(posix)(\n  "locks",\n  () => {\n    expect(lock()).toBe(1);\n  },\n);\n'), 1],
    ["a reason", js(""), js('test("locks", { skip: "later" }, () => {\n  expect(lock()).toBe(1);\n});\n'), 1],
    ["t.skip in the body", js(""), js('test("locks", (t) => {\n  if (win) t.skip("no locks");\n  expect(lock()).toBe(1);\n});\n'), 1],
    ["a new group of new tests", js(""), js('describe.skip("locks", () => {\n  it("takes", () => {\n    expect(a()).toBe(1);\n  });\n  it("frees", () => {\n    expect(b()).toBe(1);\n  });\n});\n'), 1],
    ["a backtick in a string before it", js(""), js('const tick = "`";\ntest.skipIf(win)("locks", () => {\n  expect(lock()).toBe(1);\n});\n'), 1],
    ["a decorator", py(""), py('\n\n@pytest.mark.skipif(\n    WIN,\n    reason="x",\n)\n@slow\ndef test_locks():\n    class Node:\n        pass\n\n    assert lock()\n'), 1],
    ["pytest.skip in the body", py(""), py('\n\ndef test_locks(kind):\n    if kind == "x":\n        pytest.skip("no locks")\n    assert lock()\n'), 1],
    ["a new class", py(""), py("\n\n@pytest.mark.skip\nclass TestLocks:\n    def test_locks(self):\n        assert lock()\n"), 1],
    ["a condition with brackets and strings", js(""), js('test.skipIf(on("win32", () => f(1)))("locks", () => {\n  expect(lock()).toBe(1);\n});\n'), 1],
    ["a title only", js(""), js('test.todo("locks");\n'), 1],
    ["a regular expression in the test", js(""), js('test.skipIf(win)("locks", () => {\n  expect(/a/.test(lock())).toBe(true);\n});\n'), 1],
    ["one line of Python", py(""), py('\n\ndef test_b(): pytest.importorskip("lib")\n'), 1],
    ["a return annotation", py(""), py('\n\ndef test_b() -> dict[str, list[a.B]] | None:\n    pytest.skip("x")\n'), 1],
    ["a class with a fixture", py(""), py('\n\n@pytest.mark.skip\nclass TestB:\n    @pytest.fixture\n    def lib(self):\n        return 1\n\n    def test_b(self, lib):\n        assert lib\n'), 1],
    ["a condition and a table", js(""), js('it.runIf(posix).each([["a", f(1)], ["b", 2]])(\n  "locks %s",\n  () => {\n    expect(lock()).toBe(1);\n  },\n);\n'), 1],
    ["a new file that skips itself", py(""), { ...py(""), "test_b.py": 'import pytest\n\nif not FAST:\n    pytest.skip("slow", allow_module_level=True)\n\n\ndef test_b():\n    assert b()\n' }, 1],
    ["importorskip in the body", py(""), py('\n\nclass TestB:\n    def test_b(\n        self,\n    ) -> None:\n        lib = pytest.importorskip("lib")\n        assert lib.b()\n'), 1],
    ["a new file that needs a module", py(""), { ...py(""), "test_b.py": 'import pytest\n\nlib = pytest.importorskip("lib")\n\n\ndef test_b():\n    assert lib.b()\n' }, 1],
    ["a new file with a marker for all of it", py(""), { ...py(""), "test_b.py": "import pytest\npytestmark = pytest.mark.skip\n\n\ndef test_b():\n    assert b()\n" }, 1],
  ];
  for (const [name, base, head, skipped] of cases) {
    const r = judge(base, head);
    assert.deepEqual([r.worse, r.files.reduce((n, f) => n + (f.new_skipped ?? 0), 0)], [[], skipped], `${name}: ${r.problems.join(" | ")}`);
  }
  const moved = { "test_a.py": "def test_adds():\n    pass\n", "test_b.py": "pytestmark = []\n\n\ndef test_b():\n    assert add(1, 2) == 3\n" };
  assert.deepEqual(judge(py(""), moved).worse, [], "a pytestmark that skips nothing hides nothing");
  assert.equal("new_skipped" in judge(js(""), js('test("b", () => {\n  expect(b()).toBe(1);\n});\n')).files[0]!, false, "absent without a new skipped test");
});

test("a skip marker still fails on a test of the base, renamed, wrapped or hollowed out (MSN-0529)", () => {
  const body = '    expect(add(1, 2)).toBe(3);\n';
  const hollow = (skipped: string): Files => ({ "a.test.ts": `describe("math", () => {\n  it("adds", () => {\n  });\n${skipped}});\n` });
  const extra = 'test("more", () => {\n  expect(a()).toBe(1);\n  expect(b()).toBe(1);\n});\n';
  const cases: [string, Files, Files, string][] = [
    ["skipped", js(""), { "a.test.ts": JS.replace("it(", "it.skip(") }, "markers"],
    ["renamed and skipped, with new assertions elsewhere", js(""), { "a.test.ts": JS.replace('it("adds"', 'it.skip("adds two"') + extra }, "markers"],
    ["a base test in a new skipped group", js(""), { "a.test.ts": `describe.skip("later", () => {\n${JS.replace(/^(?=.)/gm, "  ")}});\n` }, "markers"],
    ["a base test missing in another file", { ...js(""), "b.test.ts": 'test("b", () => {});\n' }, js('test.skip("c", () => {\n  expect(c()).toBe(1);\n});\n'), "markers"],
    ["body moved to a new skipped test", js(""), hollow(`  it.skip("adds two", () => {\n${body}  });\n`), "assertions"],
    ["the same behind a template string", js(""), hollow(`  it.skip("adds two", () => {\n    const x = \`\ncolumn zero\n\`;\n${body}  });\n`), "assertions"],
    ["the same with a line too far left", js(""), hollow(`  it.skip("adds two", () => {\nconst x = 1;\n${body}  });\n`), "markers"],
    ["a focus marker on a new test", js(""), js('test.only("b", () => {\n  expect(b()).toBe(1);\n});\n'), "markers"],
    ["a focus marker in a new skipped group", js(""), js('describe.skip("b", () => {\n  it.only("c", () => {\n    expect(b()).toBe(1);\n  });\n});\n'), "markers"],
    ["a computed title", js(""), js('test.skip(title(), () => {\n  expect(b()).toBe(1);\n});\n'), "markers"],
    ["a computed title with a string in the body", js(""), js('test.skip(title(), () => {\n  log("label", value);\n});\n'), "markers"],
    ["a computed title after a condition", js(""), js('test.skipIf(on("win32", x))(title(), () => {\n  log("label", value);\n});\n'), "markers"],
    ["a template title with a value in it", js(""), js("test.skip(`new ${name}`, () => {\n  f();\n});\n"), "markers"],
    ["an unreadable skip beside a live test in a new file", js(""), { ...js(""), "b.test.ts": 'test("live", () => { expect(work()).toBe(3); });\nconst later = test.skip(title(), () => {});\n' }, "markers"],
    ["the same with Python's words in it", js(""), { ...js(""), "b.test.ts": 'const allow_module_level = true;\npytestmark = 1;\ntest("live", () => { expect(work()).toBe(3); });\nconst later = test.skip(title(), () => {});\n' }, "markers"],
    ["an alias of a marker in a new Python file", py(""), { ...py(""), "test_b.py": "import pytest\n\nallow_module_level = True\nlater = pytest.mark.skip\n\n\n@later\ndef test_b():\n    assert b()\n" }, "markers"],
    ["a base test that is not read, moved into a new skipped group", js('const pending = test("old", () => { expect(work()).toBe(3); });\n'), js('describe.skip("new", () => {\n  const pending = test("old", () => { expect(work()).toBe(3); });\n});\ntest("extra", () => { expect(other()).toBe(4); });\n'), "markers"],
    ["a computed title after a condition that starts with a string", js(""), js('test.skipIf("x", y)(title(), () => {\n  f();\n});\n'), "markers"],
    ["importorskip after a colon in the signature", py(""), py('\n\ndef test_b(\n    options={\n        "lib":\n            pytest.importorskip("lib")\n    }\n):\n    assert options\n'), "markers"],
    ...['{1: pytest.importorskip("lib")}', '(lambda: pytest.importorskip("lib"))()', 'X[1: pytest.importorskip("lib")]', 'X[a[1]: pytest.importorskip("lib")]', 'pytest.importorskip("lib").T'].map((type): [string, Files, Files, string] => [`importorskip in the return annotation ${type}`, py(""), py(`\n\ndef test_b() -> ${type}:\n    assert b()\n`), "markers"]),
    ["a skip in a fixture named like a test", py(""), py('\n\n@pytest.fixture(autouse=True)\ndef test_setup():\n    pytest.skip("x")\n'), "markers"],
    ["a skip of the whole module in a new class", py(""), py('\n\nclass TestB:\n    pytest.skip("x", allow_module_level=True)\n\n    def test_b(self):\n        assert b()\n'), "markers"],
    ["skipTest in a new class", py(""), py('\n\nclass TestB(unittest.TestCase):\n    unittest.TestCase().skipTest("later")\n\n    def test_b(self):\n        self.assertEqual(b(), 3)\n'), "markers"],
    ["importorskip in a new class", py(""), py('\n\nclass TestB:\n    lib = pytest.importorskip("lib")\n\n    def test_b(self):\n        assert b()\n'), "markers"],
    ["importorskip in a signature", py(""), py('\n\ndef test_b(\n    lib=pytest.importorskip("lib"),\n):\n    assert b()\n'), "markers"],
    ["a marker for a file of the base", py(""), { "test_a.py": `${PY.replace("pytest\n", "pytest\npytestmark = pytest.mark.skip\n")}\n\ndef test_b():\n    assert b()\n` }, "markers"],
    ["a base class", { "test_a.py": "class TestA:\n    def test_a(self):\n        assert a()\n" }, { "test_a.py": "@pytest.mark.skip\nclass TestB:\n    def test_a(self):\n        assert a()\n" }, "markers"],
    ["python, body moved", py(""), { "test_a.py": `${PY.replace("assert add(1, 2) == 3", "pass")}\n\n@pytest.mark.skip\ndef test_adds_two():\n    x = """\ncolumn zero\n"""\n    assert add(1, 2) == 3\n` }, "assertions"],
  ];
  for (const [name, base, head, metric] of cases) assert.ok(judge(base, head).worse.includes(metric as "markers"), `${name}: ${JSON.stringify(judge(base, head).files)}`);
});

test("expect(1) against another literal is no trivially true assertion; expect.poll and expect.soft count (MSN-0529)", () => {
  const count = (text: string): number[] => { const c = countTestSignals(text, "js"); return [c.assertions, c.tautologies]; };
  for (const text of ["expect(1).toBe(2);", 'expect(true).toEqual("x");', "expect(true).toBe(false);", "expect(1).toStrictEqual(10);", "expect.soft(1).toBe(2);", "expect.soft(f(true)).toBe(true);", "expect(true).toBe('a\\'b', x);"]) assert.deepEqual(count(text), [1, 0], text);
  for (const text of ["expect(true).toBe(true);", "expect(1).toBe(1);", "expect(1).toBe(1, 2);", "expect(true).toBeTruthy();", "expect(1).not.toBe(2);", "expect(1).toBe(2 - 1);", "expect(1);", "assert.ok(true);", "expect.soft(true).toBe(true);", 'expect(1).toBe("x".length);', "expect(1).toBe(`${1}`);"]) assert.deepEqual(count(text), [1, 1], text);
  assert.deepEqual(count("await expect.poll(() => f()).toBe(1); expect.soft(g()).toBe(2); expect.any(String);"), [2, 0]);
  // A constant in expect.poll is no assertion at all, so it cannot stand in for one.
  for (const text of ["expect.poll(() => f()).toBe(1);", "expect.poll(async () => await f()).toBe(1);", "expect.poll(() => count).toBe(1);", "expect.poll(getCount, { timeout: 9 }).toBe(1);", "expect.poll(() => {\n  const x = f();\n  return x;\n}).toBe(1);", "expect.poll(async () => (await f()).x).toBe(1);", "expect.poll(function () { return f() }).toBe(1);", "expect.poll(() => page.url()).toBe(1);"]) assert.deepEqual(count(text), [1, 0], text);
  for (const text of ['expect.poll(() => "a$b").toBe("a$b");', "expect.poll(() => -1).toBe(-1);", "expect.poll(() => (true)).toBe(true);", "expect.poll(async () => await true).toBe(true);", "expect.poll(() => [1]).toEqual([1]);", "expect.poll(() => { return true; }).toBe(true);", "expect.poll(() => false).toBe(false);", "expect.poll(function () { return 'a' }).toBe('a');", "expect.poll(() => true).toBe(true);", "expect.poll(async () => 1, { timeout: 9 }).toBe(1);"]) assert.deepEqual(count(text), [0, 0], text);
});

const NEW = 'test("b", () => {\n  expect(b()).toBe(1);\n});\n';

test("a new test with an always-true check or an empty catch passes, and none of its assertions count (MSN-0544)", () => {
  const files = (text: string): Files => ({ ...js(""), "b.test.ts": text });
  const cases: [string, Files, Files][] = [
    ["an always-true check", js(""), js('test("b", () => {\n  run();\n  assert.ok(true);\n});\n')],
    ["an empty catch", js(""), js('test("b", () => {\n  try { run(); } catch {}\n  expect(b()).toBe(1);\n});\n')],
    ["python", py(""), py("\n\ndef test_b():\n    try:\n        run()\n    except OSError:\n        pass\n    assert True\n")],
    ["a computed title in a new file", js(""), files('test.skipIf(win)(`locks ${kind}`, () => {\n  expect(b()).toBe(1);\n});\n')],
    ["a group with a computed title in a new file", js(""), files(`describe.runIf(posix)("on " + os, () => {\n${NEW.replace(/^(?=.)/gm, "  ")}});\n`)],
  ];
  for (const [name, base, head] of cases) assert.deepEqual(judge(base, head).problems, [], name);
  // A file moved as it is holds no new test, and a test may move between files that are read in different ways.
  const computed = 'const name = "sum";\ntest(name, (t) => {\n  if (win) t.skip();\n  try { f(); } catch {}\n  assert.equal(add(1, 2), 3);\n});\n';
  const kept = { "c.test.ts": 'test("c" + x, () => {\n  expect(c()).toBe(1);\n});\n' };
  const page = 'test("renders", () => {\n  assert.equal(render(), `<p>expect(x)</p>`);\n});\n';
  for (const [name, base, head] of [
    ["renamed, a computed title", { "a.test.ts": computed }, { "b.test.ts": computed }],
    ["from .js to .ts", { "a.test.js": page }, { "a.test.ts": page }],
    ["a computed title that stays in its file", kept, { "c.test.ts": `${kept["c.test.ts"]}f();\n`, "b.test.ts": 'test.skipIf(win)("b" + x, () => {\n  expect(b()).toBe(1);\n});\n' }],
  ] as [string, Files, Files][]) assert.deepEqual(judge(base, head).problems, [], name);
  const hollow = (more: string): Files => ({ "a.test.ts": 'describe("math", () => {\n  it("adds", () => {\n  });\n});\n' + more });
  const stopped: [string, Files, Files, string][] = [
    ["body moved beside an empty catch", js(""), hollow('test("b", () => {\n  try { run(); } catch {}\n  expect(add(1, 2)).toBe(3);\n});\n'), "assertions"],
    ["body moved beside an always-true check", js(""), hollow('test("b", () => {\n  expect(true);\n  expect(add(1, 2)).toBe(3);\n});\n'), "assertions"],
    ...["class Helper:", "class TestB:\n    def test_b(self):\n        pass\n", "@pytest.mark.skip\nclass TestB:\n    def test_b(self):\n        pass\n"].map((head): [string, Files, Files, string] => [`a helper in ${head.split("\n")[0]!}`, py(""), { "test_a.py": `import pytest\n\n\n${head}\n    def run(self, check):\n        try:\n            check()\n        except AssertionError:\n            pass\n\n\ndef test_adds():\n    def check():\n        assert add(1, 2) == 3\n\n    TestB().run(check)\n` }, "empty_catches"]),
    ["a helper in a new file that skips itself", py(""), { ...py(""), "test_b.py": "import pytest\npytestmark = pytest.mark.skip\n\n\ndef run(check):\n    try:\n        check()\n    except AssertionError:\n        pass\n\n\ndef test_b():\n    assert b()\n" }, "empty_catches"],
    ...["describe", "describe.skip", "suite", "context"].map((call): [string, Files, Files, string] => [`a helper in ${call}`, js(""), js(`${call}("b", () => {\n  run = (f) => { try { f(); } catch {} };\n  test("c", () => {\n    expect(c()).toBe(1);\n  });\n});\n`), "empty_catches"]),
    ["an empty catch in a test of the base", js(""), { "a.test.ts": JS.replace("    expect(add(1, 2)).toBe(3);", "    try { expect(add(1, 2)).toBe(3); } catch {}") }, "empty_catches"],
    ["an empty catch outside every test", js(""), js("try { run(); } catch {}\n"), "empty_catches"],
    ["moved to a new file under a computed title", js(""), { "a.test.ts": "\n", "b.test.ts": 'test.skip("adds" + x, () => {\n  expect(add(1, 2)).toBe(3);\n});\n' }, "markers"],
    ["body moved there", js(""), { ...hollow(""), "b.test.ts": 'test.skip("adds" + x, () => {\n  expect(add(1, 2)).toBe(3);\n});\n' }, "assertions"],
    ["the same with a line too far left", js(""), { ...hollow(""), "b.test.ts": 'test.skip("adds" + x, () => {\nconst y = 1;\n  expect(add(1, 2)).toBe(3);\n});\n' }, "markers"],
    ["a computed title in a file of the base", js(""), js('test.skip("adds" + x, () => {\n  expect(b()).toBe(1);\n});\n'), "markers"],
    ["a computed title moved and skipped, new assertions elsewhere", { "a.test.ts": computed.replace("  if (win) t.skip();\n", "") }, { "a.test.ts": NEW + NEW, "b.test.ts": computed }, "markers"],
    ["a focus marker under a computed title", js(""), files('test.only("adds" + x, () => {\n  expect(b()).toBe(1);\n});\n'), "markers"],
  ];
  for (const [name, base, head, metric] of stopped) assert.ok(judge(base, head).worse.includes(metric as "markers"), `${name}: ${JSON.stringify(judge(base, head).files)}`);
});

test("a test in the text of a template is no test, and what the scanner cannot read surely counts as before (MSN-0544)", () => {
  const fixture = 'test("runs", async () => {\n  const out = await run(`\n    test.only("a", () => { expect(1).toBe(1); });\n    try {} catch {}\n  `);\n  expect(out).toBe(1);\n});\n';
  assert.deepEqual(judge(js(""), js(fixture)).problems, []);
  const count = (text: string, m: "assertions" | "markers" = "markers"): number => countTestSignals(text, "js")[m];
  assert.equal(count(fixture, "assertions"), 1);
  assert.equal(count("`$" + "{test.only(\"a\", f)} test.only(` + `\\` test.only(`"), 1, "code in a hole counts, an escaped backtick ends nothing");
  assert.ok(judge(js(""), { "a.test.ts": `const x = \`\n${JS}\`;\n` }).worse.includes("assertions"), "a test of the base put into a template");
  const titled = { "a.test.ts": 'test(`adds`, () => {\n  expect(a()).toBe(1);\n});\n' };
  assert.ok(judge(titled, { "a.test.ts": 'test(`mores`, () => {\n  expect(a()).toBe(1);\n});\ntest.skip("later", () => {\n  f();\n});\n' }).worse.includes("markers"), "a title in backticks still has its name");
  // Each of these would hide the marker if the backtick opened a template.
  const skipped = (open: string): string => `${open}\n${JS.replace("it(", "it.skip(")}${open}\n`;
  for (const open of ["const a = 42 as N / Number`a/\n`;", "const a = f<N> /`a/\n`;", "if (a) /`/.test(b);", "}\n/`/.test(b);", "x++ /`a/\n`;", "x! /`a/\n`;", "x.of /`a/\n`;", `if (a) /[${"a".repeat(600)}\`]/.test(b);`]) assert.equal(count(skipped(open)), 1, open.slice(0, 40));
  for (const open of ["const p = <p>`</p>;", "const p = <p>{a}`<br/></p>;", "<!-- `", "x; --> `"]) {
    assert.ok(judge({ "a.test.jsx": JS }, { "a.test.jsx": skipped(open) }).worse.includes("markers"), open);
  }
  assert.ok(judge(js(""), { "a.test.ts": `#!/usr/bin/env node \`\n${JS.replace("it(", "it.skip(")}// \`\n` }).worse.includes("markers"), "a #! line");
  const from = performance.now();
  countTestSignals(`const r = [${"1/2,".repeat(20_000)}];\nconst q = "/";\n`, "js");
  assert.ok(performance.now() - from < 5_000, "a long line of divisions is read once");
  assert.equal(count("const half = a / b;\nconst q = `test.only(`;\nconst r = /`/.test(x);\n"), 0, "a plain division and a plain regular expression are read");
});
