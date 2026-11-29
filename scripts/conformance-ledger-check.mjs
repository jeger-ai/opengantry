#!/usr/bin/env node
// MSN-0416 (#400 S1.5, spec v5.3 G3): changed conformance goldens must match the rows of the changed-goldens ledger.
//
//   node scripts/conformance-ledger-check.mjs <base-ref>
//
// Compares the working tree with the merge-base of <base-ref> and HEAD. A golden the change modifies or deletes needs
// a row added to test/conformance/CHANGES-5.0.md with its case id; a row added without such a change fails too. A case
// tagged `invariant: true` in test/conformance/cases.yaml, at the base or now, may not change at all. A new case's
// golden is not a change. Exit 0: consistent; 1: inconsistent; 2: usage or git failure.
import { execFileSync } from "node:child_process";
import console from "node:console";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import YAML from "yaml";

const GOLDEN_DIR = "test/conformance/golden";
const CASES = "test/conformance/cases.yaml";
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

const invariantIds = (text) => (text === null ? [] : (YAML.parse(text)?.cases ?? []).filter((c) => c.invariant === true).map((c) => c.id));

/** Problems with the change from `base` to the working tree; [] when the goldens and the ledger agree. */
export function ledgerProblems(root, baseRef) {
  const base = git(root, ["merge-base", baseRef, "HEAD"]).trim();
  const changed = git(root, ["diff", "--name-status", "--no-renames", base, "--", GOLDEN_DIR])
    .split("\n")
    .filter(Boolean)
    .map((l) => l.split("\t"))
    .filter(([status]) => status !== "A")
    .map(([, file]) => path.posix.basename(file, ".json"));
  const now = readFileSync(path.join(root, LEDGER), "utf8");
  const before = new Set(ledgerRows(atBase(root, base, LEDGER)));
  const added = ledgerRows(now).filter((id) => !before.has(id));
  const invariant = new Set([...invariantIds(atBase(root, base, CASES)), ...invariantIds(readFileSync(path.join(root, CASES), "utf8"))]);
  const problems = [];
  for (const id of changed) {
    if (invariant.has(id)) problems.push(`${id}: an invariant case's golden changed (G3: never; restore golden/${id}.json)`);
    else if (!added.includes(id)) problems.push(`${id}: golden changed without a row in ${LEDGER}`);
  }
  for (const id of added) if (!changed.includes(id)) problems.push(`${id}: ${LEDGER} gained a row, but its golden did not change`);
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
