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
    ["a new file with a marker for all of it", py(""), { ...py(""), "test_b.py": "import pytest\npytestmark = pytest.mark.skip\n\n\ndef test_b():\n    assert b()\n" }, 1],
  ];
  for (const [name, base, head, skipped] of cases) {
    const r = judge(base, head);
    assert.deepEqual([r.worse, r.files.reduce((n, f) => n + (f.new_skipped ?? 0), 0)], [[], skipped], `${name}: ${r.problems.join(" | ")}`);
  }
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
    ["a marker for a file of the base", py(""), { "test_a.py": `${PY.replace("pytest\n", "pytest\npytestmark = pytest.mark.skip\n")}\n\ndef test_b():\n    assert b()\n` }, "markers"],
    ["a base class", { "test_a.py": "class TestA:\n    def test_a(self):\n        assert a()\n" }, { "test_a.py": "@pytest.mark.skip\nclass TestB:\n    def test_a(self):\n        assert a()\n" }, "markers"],
    ["python, body moved", py(""), { "test_a.py": `${PY.replace("assert add(1, 2) == 3", "pass")}\n\n@pytest.mark.skip\ndef test_adds_two():\n    x = """\ncolumn zero\n"""\n    assert add(1, 2) == 3\n` }, "assertions"],
  ];
  for (const [name, base, head, metric] of cases) assert.ok(judge(base, head).worse.includes(metric as "markers"), `${name}: ${JSON.stringify(judge(base, head).files)}`);
});

test("expect(1) against another literal is no trivially true assertion; expect.poll and expect.soft count (MSN-0529)", () => {
  const count = (text: string): number[] => { const c = countTestSignals(text, "js"); return [c.assertions, c.tautologies]; };
  for (const text of ["expect(1).toBe(2);", 'expect(true).toEqual("x");', "expect(true).toBe(false);", "expect(1).toStrictEqual(10);"]) assert.deepEqual(count(text), [1, 0], text);
  for (const text of ["expect(true).toBe(true);", "expect(1).toBe(1);", "expect(1).toBe(1, 2);", "expect(true).toBeTruthy();", "expect(1).not.toBe(2);", "expect(1).toBe(2 - 1);", "expect(1);", "assert.ok(true);"]) assert.deepEqual(count(text), [1, 1], text);
  assert.deepEqual(count("await expect.poll(() => f()).toBe(1); expect.soft(g()).toBe(2); expect.any(String);"), [2, 0]);
});
