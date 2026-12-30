/**
 * The one path matcher (ADR-0052 B2 `owner`). Globs: `*` and `?` inside one segment, `**` any depth (a leading `**\/`
 * also matches the root); `\` counts as `/`, a leading `./` is ignored. A glob matches whole paths (layers, rules,
 * cage `glob:`); a pattern covers a path when it matches it or a folder above it (protected paths, scopes, contracts).
 * Both sides are compared in one Unicode form: `ü` can be one character or `u` with a mark, and nobody sees which (MSN-0545).
 */

function normalize(p: string): string {
  return p.replace(/\\/g, "/").replace(/^(\.\/)+/, "");
}

/** A pattern or path as it is compared, in Unicode form NFC. `globToRegExp` alone keeps the form: npm's workspace names are npm's. */
const comparable = (p: string): string => normalize(p).normalize("NFC");

const compiled = new Map<string, RegExp>();

/** The glob as an anchored RegExp (compiled once per glob). */
export function globToRegExp(glob: string): RegExp {
  const g = normalize(glob);
  const cached = compiled.get(g);
  if (cached) return cached;
  let re = "";
  for (let i = 0; i < g.length; i += 1) {
    const c = g[i]!;
    if (c === "*") {
      if (g[i + 1] === "*") {
        const slashAfter = g[i + 2] === "/";
        re += slashAfter ? "(?:.*/)?" : ".*";
        i += slashAfter ? 2 : 1;
      } else re += "[^/]*";
    } else if (c === "?") re += "[^/]";
    else re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  const out = new RegExp(`^${re}$`, "s"); // `.` also matches a line break: a folder name may hold one
  compiled.set(g, out);
  return out;
}

/** True when the glob matches the whole repository-relative path. */
export function pathMatchesGlobPattern(repoRelPath: string, glob: string): boolean {
  return globToRegExp(comparable(glob)).test(comparable(repoRelPath));
}

const covering = new Map<string, RegExp | null>();

/** The pattern's anchored RegExp, null when it covers everything; compiled once per pattern (MSN-0470: the cage judges every file). */
function coverRegExp(pattern: string): RegExp | null {
  let re = covering.get(pattern);
  if (re !== undefined) return re;
  let g = comparable(pattern);
  while (g.endsWith("/")) g = g.slice(0, -1); // a loop: /\/+$/ is quadratic on many slashes (CodeQL)
  re = g === "" || g === "." ? null : globToRegExp(g);
  covering.set(pattern, re);
  return re;
}

/** True when the pattern matches the path or a folder above it; `.` and an empty pattern cover everything. */
export function patternCoversPath(pattern: string, repoRelPath: string): boolean {
  const re = coverRegExp(pattern);
  if (re === null) return true;
  const p = comparable(repoRelPath);
  if (re.test(p)) return true;
  for (let i = p.indexOf("/"); i !== -1; i = p.indexOf("/", i + 1)) if (re.test(p.slice(0, i))) return true;
  return false;
}

/** The folders above a repository-relative path, the nearest first. */
const above = (file: string): string[] => [...file.matchAll(/\//g)].map((m) => file.slice(0, m.index)).reverse();

/** Whether a path is new to the files `there`: not one of them, and neither below the name of one nor a folder that held one, in either Unicode form. */
export function newTo(there: Iterable<string>): (file: string) => boolean {
  const names = new Set([...there].map((f) => f.normalize("NFC"))), folders = new Set([...names].flatMap(above));
  return (path) => {
    const file = path.normalize("NFC");
    return !names.has(file) && !folders.has(file) && !above(file).some((dir) => names.has(dir));
  };
}
