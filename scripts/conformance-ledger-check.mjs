#!/usr/bin/env node
// MSN-0416 (#400 S1.5, spec v5.3 G3): changed conformance goldens must match the rows of the changed-goldens ledger.
//
//   node scripts/conformance-ledger-check.mjs <base-ref>
//
// Compares the working tree with the merge-base of <base-ref> and HEAD:
// - a golden the change modifies or deletes needs a row added to test/conformance/CHANGES-5.0.md with its case id, and
//   a row added without such a change fails (rows count as a multiset: a case may change in two slices), unless the
//   case is new since the base: on a release branch it was added in one slice and changed in a later one;
// - a case tagged `invariant: true` in test/conformance/cases.yaml, at the base or now, may not change its golden, and a
//   case invariant at the base keeps its whole entry (no skip, no new normalize, the same args, stdin, env, ...);
// - a change to the harness (run.test.mjs, build-fixtures.mjs) needs a row whose case is `harness`, since a normalizer
//   or fixture change can hide a difference.
// A new case's golden is not a change. Exit 0: consistent; 1: inconsistent; 2: usage or git failure.
import { execFileSync } from "node:child_process";
import console from "node:console";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import YAML from "yaml";

const GOLDEN_DIR = "test/conformance/golden";
const CASES = "test/conformance/cases.yaml";
const HARNESS = ["test/conformance/run.test.mjs", "test/conformance/build-fixtures.mjs"];
const HARNESS_ROW = "harness";
const LEDGER = "test/conformance/CHANGES-5.0.md";
const BEGIN = "<!-- conformance-ledger:begin -->";
const END = "<!-- conformance-ledger:end -->";

const git = (root, args) => execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
const atBase = (root, base, file) => {
  try {
    return git(root, ["show", `${base}:${file}`]);
  } catch {
    return null;
  }
};

/** Case ids of the ledger rows (first cell, backticks allowed); throws on a row without an id. */
export function ledgerRows(text) {
  if (text === null) return [];
  const b = text.indexOf(BEGIN);
  const e = text.indexOf(END);
  if (b < 0 || e < b) throw new Error(`${LEDGER} has no ${BEGIN} … ${END} block`);
  const ids = [];
  for (const line of text.slice(b + BEGIN.length, e).split("\n")) {
    const t = line.trim();
    if (!t.startsWith("|") || /^\|\s*case\s*\|/.test(t) || /^\|[\s|:-]+\|$/.test(t)) continue;
    const id = t.split("|")[1].trim().replaceAll("`", "");
    if (!id) throw new Error(`a ${LEDGER} row has no case id: ${t}`);
    ids.push(id);
  }
  return ids;
}

const casesOf = (text) => (text === null ? [] : (YAML.parse(text)?.cases ?? []));
const invariantIds = (text) => casesOf(text).filter((c) => c.invariant === true).map((c) => c.id);
/** Stable text of a case entry, key order ignored. */
const entryText = (c) => JSON.stringify(c, (_k, v) => (v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => a.localeCompare(b))) : v));

/** Rows in `now` beyond those in `before`, counted per case id. */
function addedRows(before, now) {
  const left = new Map();
  for (const id of before) left.set(id, (left.get(id) ?? 0) + 1);
  return now.filter((id) => {
    const n = left.get(id) ?? 0;
    if (n === 0) return true;
    left.set(id, n - 1);
    return false;
  });
}

/** Problems with the change from `base` to the working tree; [] when the goldens and the ledger agree. */
export function ledgerProblems(root, baseRef) {
  const base = git(root, ["merge-base", baseRef, "HEAD"]).trim();
  const changed = git(root, ["diff", "--name-status", "--no-renames", base, "--", GOLDEN_DIR])
    .split("\n")
    .filter(Boolean)
    .map((l) => l.split("\t"))
    .filter(([status]) => status !== "A")
    .map(([, file]) => path.posix.basename(file, ".json"));
  const added = addedRows(ledgerRows(atBase(root, base, LEDGER)), ledgerRows(readFileSync(path.join(root, LEDGER), "utf8")));
  const baseCasesText = atBase(root, base, CASES);
  const headCasesText = readFileSync(path.join(root, CASES), "utf8");
  const invariant = new Set([...invariantIds(baseCasesText), ...invariantIds(headCasesText)]);
  const problems = [];
  for (const id of changed) {
    if (invariant.has(id)) problems.push(`${id}: an invariant case's golden changed (G3: never; restore golden/${id}.json)`);
    else if (!added.includes(id)) problems.push(`${id}: golden changed without a row in ${LEDGER}`);
  }
  // An invariant case keeps its whole entry: a skip, a new normalizer or other args would hide a change its golden cannot show.
  const head = new Map(casesOf(headCasesText).map((c) => [c.id, c]));
  for (const c of casesOf(baseCasesText).filter((x) => x.invariant === true)) {
    const now = head.get(c.id);
    if (now === undefined) problems.push(`${c.id}: an invariant case was removed from ${CASES}`);
    else if (entryText(now) !== entryText(c)) problems.push(`${c.id}: an invariant case's entry in ${CASES} changed (G3: never)`);
  }
  const harnessChanged = git(root, ["diff", "--name-only", base, "--", ...HARNESS]).trim() !== "";
  if (harnessChanged && !added.includes(HARNESS_ROW)) problems.push(`the conformance harness changed (${HARNESS.join(", ")}) without a \`${HARNESS_ROW}\` row in ${LEDGER}`);
  const isNew = (id) => existsSync(path.join(root, GOLDEN_DIR, `${id}.json`)) && atBase(root, base, `${GOLDEN_DIR}/${id}.json`) === null;
  for (const id of added) {
    if (id === HARNESS_ROW ? !harnessChanged : !changed.includes(id) && !isNew(id)) problems.push(`${id}: ${LEDGER} gained a row, but ${id === HARNESS_ROW ? "the harness" : "its golden"} did not change`);
  }
  return problems;
}

function main(argv) {
  const baseRef = argv[0];
  if (!baseRef || argv.length > 1) {
    console.error("usage: node scripts/conformance-ledger-check.mjs <base-ref>");
    return 2;
  }
  const root = git(process.cwd(), ["rev-parse", "--show-toplevel"]).trim();
  if (!existsSync(path.join(root, LEDGER))) {
    console.error(`conformance-ledger: no ${LEDGER}`);
    return 2;
  }
  const problems = ledgerProblems(root, baseRef);
  for (const p of problems) console.error(`conformance-ledger: ${p}`);
  if (problems.length > 0) return 1;
  console.log(`conformance-ledger: OK (goldens and ${LEDGER} agree since ${baseRef})`);
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (e) {
    console.error(`conformance-ledger: ${e instanceof Error ? e.message : String(e)}`);
    process.exitCode = 2;
  }
}
