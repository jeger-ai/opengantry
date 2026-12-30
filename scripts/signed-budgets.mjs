// MSN-0413 (#400 S1.2b): read the owner-signed budgets from ADR-0064 (section "Signed budgets").
//
// The table sits between the markers below. Each row is `| id | what | limit | checked by |`. A size limit is written
// `1,348,724 bytes`, a cold-start limit `2.31×` (current over the published 4.1.0 packages, timed in the same run), a
// limit on net production lines `4,259 lines` (MSN-0497, MSN-0511, MSN-0518, MSN-0521,
// MSN-0523, MSN-0529, MSN-0532, MSN-0533, MSN-0534, MSN-0535, MSN-0536, MSN-0537, MSN-0539, MSN-0540, MSN-0541, MSN-0544, MSN-0545, MSN-0546, MSN-0547, MSN-0549, MSN-0550).
// The block must say who signed and when, and the Node major the gzip limits apply to.
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const DEFAULT_ADR = path.join(repoRoot, ".gitagent", "out-of-scope", "ADR-0064-effect-migration.md");
const BEGIN = "<!-- budgets:signed:begin -->";
const END = "<!-- budgets:signed:end -->";
const SIGNED_RE = /Signed by the owner .*?on (\d{4}-\d{2}-\d{2})/;
const GZIP_MAJOR_RE = /gzip limits apply on Node major (\d+)/;
const ROW_RE = /^\|\s*`?([a-z][a-z0-9.-]*)`?\s*\|\s*(.+?)\s*\|\s*([0-9][0-9,.]*)\s*(bytes|×|lines)\s*\|\s*(.+?)\s*\|$/;
/** A table line whose first cell is a budget id: it must parse as a row, or the block is refused (never skipped). */
const ID_CELL_RE = /^\|\s*`?((?:size|cold|net)\.[^`|\s]*)`?\s*\|/;

/**
 * Parse the signed budgets. Throws with a fix when the block, the signature, the gzip major or a required id is
 * missing, or an id appears twice. Returns { signedOn, gzipMajor, rows: Map<id, { what, limit, unit }> }.
 */
export function readSignedBudgets(required, adr = DEFAULT_ADR) {
  const text = readFileSync(adr, "utf8");
  const b = text.indexOf(BEGIN);
  const e = text.indexOf(END);
  if (b < 0 || e < b) throw new Error(`${path.basename(adr)} has no ${BEGIN} … ${END} block (ADR-0064, Signed budgets)`);
  const block = text.slice(b + BEGIN.length, e);
  const signedOn = SIGNED_RE.exec(block)?.[1];
  if (!signedOn) throw new Error(`the signed budgets block in ${path.basename(adr)} does not say "Signed by the owner … on YYYY-MM-DD"`);
  const gzipMajor = Number(GZIP_MAJOR_RE.exec(block)?.[1]);
  if (!Number.isInteger(gzipMajor)) throw new Error(`the signed budgets block in ${path.basename(adr)} does not say "gzip limits apply on Node major N"`);
  const rows = new Map();
  for (const line of block.split("\n")) {
    const m = ROW_RE.exec(line.trim());
    if (!m) {
      const id = ID_CELL_RE.exec(line.trim())?.[1];
      if (id !== undefined) throw new Error(`signed budget row ${id} in ${path.basename(adr)} is malformed (want \`| id | budget | N bytes, N × or N lines | checked by |\`): ${line.trim()}`);
      continue;
    }
    const [, id, what, num, unit] = m;
    if (rows.has(id)) throw new Error(`signed budget ${id} appears twice in ${path.basename(adr)}`);
    const kind = unit === "×" ? "ratio" : unit;
    const wanted = { size: "bytes", cold: "ratio", net: "lines" }[id.split(".")[0]];
    if (wanted === undefined) throw new Error(`signed budget ${id} is neither a size.*, a cold.* nor a net.* row`);
    if (kind !== wanted) throw new Error(`signed budget ${id} must be written in ${wanted === "ratio" ? "× (a ratio)" : wanted}, not ${unit}`);
    const limit = Number(num.replaceAll(",", ""));
    if (!Number.isFinite(limit) || limit <= 0) throw new Error(`signed budget ${id} has no positive limit (${num})`);
    rows.set(id, { what, limit, unit: kind });
  }
  const missing = required.filter((id) => !rows.has(id));
  if (missing.length > 0) throw new Error(`no signed budget for ${missing.join(", ")} in ${path.basename(adr)}; the owner signs each row`);
  return { signedOn, gzipMajor, rows };
}

/** `--name value` from argv, or undefined. */
export function option(argv, name) {
  const i = argv.indexOf(name);
  if (i < 0) return undefined;
  const v = argv[i + 1];
  if (v === undefined || v.startsWith("--")) throw new Error(`${name} takes a value`);
  return v;
}

export const fmt = (n) => n.toLocaleString("en-US");
