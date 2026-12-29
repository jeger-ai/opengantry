// MSN-0449 (#400 S3.2b): the test files are read through a SourceTree, so the evaluation is an Effect.
import { Effect } from "effect";
import { blankComments, blankTemplates } from "#core/import-scanner.js";
import { patternCoversPath } from "#core/path-glob.js";
import type { SourceTree, Tree } from "./imports.js";
import { blankPython } from "./python-imports.js";

/**
 * Test integrity (ADR-0058): a change must not pass by weakening the tests that judge it. Over the test files a
 * contract names, verify counts at the base and at the head what an agent changes to turn a red suite green:
 * assertions (fewer), skip and focus markers (`.skip`, `.only`, `xit`, `@pytest.mark.skip`), trivially true
 * assertions (`expect(true)`, `assert True`) and empty catch blocks (`catch {}`, `except: pass`). Totals over all
 * changed test files are compared, so splitting, moving or renaming a test file is fine and deleting tests is not.
 * A skip marker on a new test is fine while no test of the base is missing (MSN-0529), and so are an always-true check and
 * an empty catch (MSN-0544). Comments and the text of JS templates are blanked first; the counts are digests, never file contents.
 */

export interface VerifyTestsRule {
  /** Globs of the test files the check covers. */
  files: string[];
  /** Test files whose assertions may go down or that may be deleted under this contract (an approved refactoring). */
  allowReduction: string[];
}

export type TestMetric = "assertions" | "markers" | "tautologies" | "empty_catches";

export interface TestFileCounts {
  file: string;
  base: Record<TestMetric, number>;
  /** As judged: without the counts of new tests that skip, hold an always-true check or an empty catch. */
  head: Record<TestMetric, number>;
  /** Skip markers of new tests that were let through; absent when there are none. */
  new_skipped?: number;
}

export interface TestIntegrity {
  /** Changed test files compared (allow_reduction files excluded from the assertion total). */
  files: TestFileCounts[];
  /** Covered test files in a language verify cannot read. */
  skipped: string[];
  /** The metrics that got worse over the compared files. */
  worse: TestMetric[];
  /** One line per metric that got worse; empty when the tests held. */
  problems: string[];
}

type TestLang = "js" | "py";

const JS_EXT = [".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".mts", ".cts"];

const JS: Record<TestMetric, RegExp[]> = {
  assertions: [/\bexpect\s*(?:\.\s*(?:soft\s*|poll\s*(?=\(\s*(?:[A-Za-z_$][\w.$]*\s*[,)]|(?:async\s*)?(?:function\s*)?\(\s*\)\s*(?:=>\s*)?(?:\{\s*)?(?:return\b\s*)?(?:await\s+|\(\s*)*(?!(?:true|false|null|undefined|NaN|Infinity|void|return|await)\b)[A-Za-z_$]))))?\(/g, /\bassert\s*(?:\.\s*[A-Za-z_$][\w$]*\s*)?\(/g],
  markers: [
    /\b(?:describe|it|test|context|suite|t)(?:\s*\.\s*\w+){0,8}?\s*\.\s*(?:only|skip|todo|if|skipIf|todoIf|runIf|fails|failing|fixme)\s*[.(`]/g,
    /\b(?:xit|xdescribe|xtest|xcontext|xspecify|fit|fdescribe)\s*\(/g,
    /\b(?:skip|only|todo)\s*:\s*true\b/g,
  ],
  // Compared with another literal it fails, so `expect(1).toBe(2)` is a deliberate failure, not a check that cannot fail.
  tautologies: [
    /\bassert(?:\s*\.\s*ok)?\s*\(\s*(?:true|1)\s*\)/g,
    /\bexpect\s*(?:\.\s*soft\s*)?\(\s*(?:true|1)\s*\)(?!\s*\.\s*(?:toBe|toEqual|toStrictEqual)\s*\(\s*(?:(["'`])(?:(?!\1)[^\\\n$]|\\.)*\1|false|null|undefined|0|[2-9]\d*|1\d+)\s*[,)])/g,
  ],
  empty_catches: [/\bcatch\b(?:\s*\([^)]*\))?\s*\{\s*\}/g, /\.catch\s*\(\s*\(\s*\w*\s*\)\s*=>\s*\{\s*\}\s*\)/g],
};

const PY: Record<TestMetric, RegExp[]> = {
  assertions: [/^[ \t]*assert\b/gm, /\bself\.assert\w*\s*\(/g, /\bpytest\.raises\s*\(/g],
  markers: [
    /\bpytest\.mark\.(?:skip|skipif|xfail)\b/g,
    /@unittest\.(?:skip|skipIf|skipUnless|expectedFailure)\b/g,
    /\bpytest\.(?:skip|importorskip|xfail)\s*\(|\bskipTest\s*\(|\braise\s+(?:unittest\.)?SkipTest\b|^\s*__test__\s*=\s*False\b/gm,
  ],
  tautologies: [/^[ \t]*assert[ \t]+(?:True|1)[ \t]*$/gm],
  empty_catches: [/\bexcept\b[^:\n]*:\s*pass\b/g],
};

const METRICS: readonly TestMetric[] = ["assertions", "markers", "tautologies", "empty_catches"];
const ZERO: Record<TestMetric, number> = { assertions: 0, markers: 0, tautologies: 0, empty_catches: 0 };

function languageOf(file: string): TestLang | null {
  if (file.endsWith(".py")) return "py";
  return JS_EXT.some((ext) => file.endsWith(ext)) ? "js" : null;
}

const SCAN = /(["'`])(?:(?!\1)[^\\\n]|\\.)*\1|\\.|\b(?:test|it|describe|suite|context|t)(?:\.\w+){0,8}\s*\(|\b(?:skip|todo)\s*:\s*(?=["'`])|=>\s*\{?|\)\s*\{|[(){}[\],:]/g;

/**
 * Skip or todo reasons (`skip: "later"`) in the arguments of a test call, but not in a function there, whose
 * body without braces ends at the next comma or colon. One pass; a
 * bracket closes only its own kind, so a regex or a template that confuses the pass counts too much rather than too little.
 */
function countReasons(code: string): number {
  const open: { bracket: string; inTest: boolean; body?: boolean }[] = [];
  let found = 0;
  for (const [token] of code.matchAll(SCAN)) {
    const closed = [")(", "}{", "]["].includes(token[0]! + String(open.at(-1)?.bracket)) && open.pop() !== undefined;
    const top = open.at(-1);
    const [bracket, inTest] = [token.at(-1)!, top?.inTest === true && !top.body];
    if (top && /^(?:[,:]|=>\s*)$/.test(token)) top.body = token.startsWith("=>");
    if (/^\w.*\($|^[=)].*\{$|^[({[]$/s.test(token)) open.push({ bracket, inTest: /^\w/.test(token) || ((token.length === 1 || (token[0] === ")" && !closed)) && inTest) });
    else if (/^\w/.test(token) && inTest) found += 1;
  }
  return found;
}

const NOT_READ = /^#!|<\/[\w>]|\/>|<!--|--!?>/; // by the scanner: a `#!` line, and JSX and HTML comments, which no .ts file has
const read = (tree: SourceTree, file: string): Tree<string> => Effect.flatMap(tree.has(file), (has) => (has ? Effect.map(tree.read(file), (text) => text ?? "") : Effect.succeed("")));

/** The code of a file; JS without the text of templates, for a test in it does not run, or null when that cannot be read surely. */
const codeOf = (file: string, lang: TestLang, text: string): string | null => (lang === "py" ? blankPython(text) : (/\.[mc]?ts$/.test(file) ? /^#!/ : NOT_READ).test(text) ? null : blankTemplates(text));

function countCode(code: string, lang: TestLang): Record<TestMetric, number> {
  const table = lang === "js" ? JS : PY;
  const out = { ...ZERO, markers: lang === "js" ? countReasons(code) : 0 };
  for (const metric of METRICS) for (const re of table[metric]) out[metric] += code.match(re)?.length ?? 0;
  return out;
}

/** The four counts of one test file's text. */
export const countTestSignals = (text: string, lang: TestLang): Record<TestMetric, number> => countCode(codeOf("", lang, text) ?? blankComments(text), lang);

interface Source { file: string; lang: TestLang; base: string; head: string; titles: string[] } // the code of both sides, and the same with the text of templates

/** A test from its declaration to the line `end`. No name: a computed title, or a block that was not read to its end. A Python class (`group`) need not hold tests. */
interface Block { name: string | undefined; computed: boolean; group: boolean; start: number; end: number }

const JS_CALL = /(?<![.\w$])(?:x?(?:describe|it|test|context|specify)|fit|fdescribe|suite|t\s*\.\s*(?:test|it|describe))(?:\s*\.\s*\w+)*\s*[(`]/g;
const JS_TITLE = /^[\w.\s]+(?:(?:`[^`]*`|\((?:[^()]|\((?:[^()]|\([^()]*\))*\)){0,2000}\))[\w.\s]*){0,2}(?<!\b(?:skipIf|runIf|todoIf|if|each|for)\s*)\(\s*(["'`])((?:(?!\1|\$\{)[^\\]|\\[^]){0,400})\1\s*[,)]/; // the first argument of the call, after a `(condition)` and a table; no `${value}`
const JS_CLOSED = /^[^\n]*\)[^\n({[,>]*$|\n\s*[)\]}`][^\n]*$/; // one line, or a last line that starts with its end; a line too far left cuts a block short
const PY_TEST = /^(?:async\s+)?(?:def\s+(test\w*)|class\s+(\w+))/;
const PY_MODULE = /\bpytest\.(?:skip|importorskip)\s*\(|\bskipTest\s*\(|\bSkipTest\b/; // run at import (a class body, a decorator, a signature), it skips the whole module
const PY_HEAD = /^[^]*?\bdef\s+\w+\s*\((?:[^()]|\((?:[^()]|\([^()]*\))*\)){0,2000}\)\s*(?:->[\w.\s|]*(?:\[(?:[^[\](){}:]|\[[^[\](){}:]*\])*\][\w.\s|]*)*)?:/; // up to the body, if the return type is simple
const FOCUS = /\.\s*only\b|\bonly\s*:|\b(?:fit|fdescribe)\s*\(/;

/** The tests of a file: a declaration starts a line, and its block ends by indentation (template strings left out). */
function blocksOf(code: string, lang: TestLang, titles: string): Block[] {
  const [lines, text] = [code.split("\n"), titles.split("\n")];
  let ticks = 0;
  const indent = lines.map((line) => {
    const inTemplate = lang === "js" && ticks % 2 === 1;
    ticks += line.replace(inTemplate ? /\\./g : /\\.|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g, "").split("`").length - 1;
    return inTemplate ? Infinity : line.search(/\S/);
  });
  const endOf = (start: number): number => {
    let end = start + 1;
    while (end < lines.length && (indent[end]! < 0 || indent[end]! > lines[start]!.search(/\S/) || /^\s*[)\]}]/.test(lines[end]!))) end += 1;
    return end;
  };
  const out: Block[] = [];
  let decorator = -1;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!.trim();
    const own = lang === "js" && line.replace(/^await\s+/, "").search(JS_CALL) === 0 ? text.slice(i, endOf(i)).join("\n").trim() : "";
    const name = JS_CLOSED.test(own) ? JS_TITLE.exec(own)?.[2] : undefined;
    if (own) out.push({ name, computed: name === undefined && JS_CLOSED.test(own), group: false, start: i, end: endOf(i) });
    if (lang === "js" || !line) continue;
    const start = decorator >= 0 && indent[decorator] === indent[i] ? decorator : i;
    const found = PY_TEST.exec(line);
    if (found) out.push({ name: found[1] ?? found[2], computed: false, group: !found[1], start, end: endOf(i) });
    decorator = line.startsWith("@") ? start : -1;
    if (decorator >= 0) i = endOf(i) - 1;
  }
  return out;
}

/**
 * The counts of each file's head without its new tests that skip, or hold an always-true check or an empty catch; their
 * assertions go too, so a live test cannot be hollowed out into one of them. Nothing goes when a test of the base is missing at the head (a rename counts), and no block that
 * holds a test of the base, a test call that was not read, or a focus marker. What cannot be read stays: its marker counts.
 */
function withoutNewSkipped(sources: readonly Source[]): Record<TestMetric, number>[] {
  const [before, after] = (["base", "head"] as const).map((side, i) => sources.map((s) => blocksOf(s[side], s.lang, s.titles[i]!))) as [Block[][], Block[][]];
  const times = (all: Block[][]): Map<string | undefined, number> => all.flat().reduce((m, b) => (b.group ? m : m.set(b.name, (m.get(b.name) ?? 0) + 1)), new Map<string | undefined, number>());
  const [old, now] = [new Set(before.flat().map((b) => b.name)), times(after)];
  if ([...times(before)].some(([name, n]) => (now.get(name) ?? 0) < n)) return sources.map((s) => countCode(s.head, s.lang));
  const stayed = (times(after.filter((_, i) => sources[i]!.base !== "")).get(undefined) ?? 0) >= (times(before).get(undefined) ?? 0); // no computed title left its file
  return sources.map(({ lang, base, head }, i) => {
    const isNew = (b: Block): boolean => (b.name === undefined ? b.computed && base === "" && stayed : !old.has(b.name));
    const [lines, source, always, blocks] = [head.split("\n"), head.split("\n"), head.split("\n"), after[i]!]; // `always`: for always-true checks and empty catches, which go with a test only, as a helper in a skipped group can run
    const drop = ({ start, end, group }: Block): void => {
      const code = lines.slice(start, end).join("\n");
      const atImport = lang === "js" ? "" : group ? code : (PY_HEAD.exec(code)?.[0] ?? code);
      const { markers, tautologies, empty_catches } = countCode(code, lang);
      const isTest = !group && !/^\s*(?:await\s+)?(?:x?(?:describe|context)|suite|fdescribe|t\s*\.\s*describe)\b/.test(code);
      if (markers + (isTest ? tautologies + empty_catches : 0) > 0 && !FOCUS.test(code) && !PY_MODULE.test(atImport) && (group || !/\bfixture\b/.test(atImport))) for (const text of isTest ? [lines, always] : [lines]) text.fill("", start, end);
    };
    for (const b of blocks.filter(isNew).sort((x, y) => x.end - x.start - (y.end - y.start))) { // innermost first: a skipped test takes itself out, not its group
      const inside = blocks.filter((x) => x.start >= b.start && x.start < b.end);
      if (inside.every((x) => x.group || isNew(x)) && (lang === "py" || source.slice(b.start, b.end).join("\n").match(JS_CALL)?.length === inside.length)) drop(b);
    }
    // Python has markers for the whole file: fine when the file and every test in it are new.
    if (lang === "py" && base === "" && blocks.length > 0 && blocks.every(isNew) && /^(?:pytestmark\s*=\s*(?:[[(][^\])]*?)?pytest\.mark\.(?:skip|skipif|xfail)\b|(?:\w+\s*=\s*)?pytest\.(?:skip|importorskip)\s*\()|^\s*pytest\.skip\s*\([^]{0,400}?\ballow_module_level\s*=\s*True\b/m.test(lines.join("\n"))) lines.length = 0;
    const { markers, assertions } = countCode(lines.join("\n"), lang);
    return { ...countCode(always.join("\n"), lang), markers, assertions };
  });
}

const LABEL: Record<TestMetric, string> = {
  assertions: "assertions in the changed test files went down",
  markers: "skip or focus markers were added",
  tautologies: "trivially true assertions were added",
  empty_catches: "empty catch or except blocks were added in test files",
};

function detail(files: readonly TestFileCounts[], metric: TestMetric): string {
  return files
    .filter((f) => f.head[metric] !== f.base[metric])
    .map((f) => `${f.file} ${String(f.base[metric])} -> ${String(f.head[metric])}`)
    .join(", ");
}

/** Judge the changed test files of a contract between the base and the head. */
export function evaluateTestIntegrity(rule: VerifyTestsRule, changed: readonly string[], head: SourceTree, base: SourceTree): Tree<TestIntegrity> {
  return Effect.gen(function* () {
    const covered = changed.filter((f) => rule.files.some((g) => patternCoversPath(g, f)));
    const skipped: string[] = [];
    const sources: Source[] = [];
    let sure = true;
    for (const file of covered) {
      const lang = languageOf(file);
      if (!lang) { skipped.push(file); continue; }
      const sides = [yield* read(base, file), yield* read(head, file)];
      const code = sides.map((text) => codeOf(file, lang, text));
      sure &&= !code.includes(null);
      sources.push({ file, lang, base: code[0]!, head: code[1]!, titles: sides.map(lang === "js" ? blankComments : blankPython) });
    }
    if (!sure) for (const s of sources) [s.base, s.head] = s.titles as [string, string]; // all files alike: a test may have moved from one to another
    const kept = withoutNewSkipped(sources);
    const files = sources.map((s, i): TestFileCounts => {
      const [all, judged] = [countCode(s.head, s.lang), kept[i]!];
      return { file: s.file, base: countCode(s.base, s.lang), head: judged, ...(all.markers > judged.markers ? { new_skipped: all.markers - judged.markers } : {}) };
    });
    const problems: string[] = [];
    const worse: TestMetric[] = [];
    for (const metric of METRICS) {
      const judged = metric === "assertions" ? files.filter((f) => !rule.allowReduction.some((g) => patternCoversPath(g, f.file))) : files;
      const b = judged.reduce((n, f) => n + f.base[metric], 0);
      const h = judged.reduce((n, f) => n + f.head[metric], 0);
      if (metric === "assertions" ? h < b : h > b) {
        worse.push(metric);
        problems.push(`tests: ${LABEL[metric]} (${String(b)} -> ${String(h)}: ${detail(judged, metric)})`);
      }
    }
    return { files, skipped, worse, problems };
  });
}
