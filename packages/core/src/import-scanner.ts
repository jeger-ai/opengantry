/** Pure import-site extraction shared by discovery, architecture, and mission contracts. */

export interface ImportMeta {
  spec: string;
  line: number;
  column: number;
  snippet: string;
}

export type ImportSiteKind = "static" | "export_from" | "dynamic_import" | "require" | "dynamic_import_expr" | "require_expr";

export interface ImportSite {
  kind: ImportSiteKind;
  spec: string | null;
  expression?: string;
  line: number;
  column: number;
  snippet: string;
}

const ID = String.raw`(?:[\p{ID_Continue}$]|\\u[\da-fA-F{}]+)+`;
const NAMED = String.raw`\{(?:[^{}"']|"[^"\n]*"|'[^'\n]*')*\}`;
const NAMESPACE = String.raw`\*\s*as\s+${ID}`;
const FROM = String.raw`\s*\bfrom\s*["']([^"']+)["']`;
/** An import or export clause as the grammar has it, with or without spaces; the specifier is the first group. */
const IMPORT_RE = new RegExp(String.raw`\bimport(?:\s+(?:type|defer|source)\b)??\s*(?:${ID}\s*(?:,\s*(?:${NAMED}|${NAMESPACE}))?|${NAMED}|${NAMESPACE})${FROM}|\bimport\s*["']([^"']+)["']`, "gu");
const EXPORT_FROM_RE = new RegExp(String.raw`\bexport(?:\s+type\b)?\s*(?:\*(?:\s*as\s+(?:${ID}|"[^"\n]*"|'[^'\n]*'))?|${NAMED})${FROM}`, "gu");
const DYNAMIC_IMPORT_RE = /\bimport\s*\(\s*([^)]*?)\s*\)/g;
const REQUIRE_RE = /\brequire\s*\(\s*([^)]*?)\s*\)/g;
const LITERAL_ARG_RE = /^(["'])([^"'\n]+)\1$/;
const TEMPLATE_LITERAL_ARG_RE = /^`([^`$\n]+)`$/;

type BlankMode = "code" | "sq" | "dq" | "tmpl" | "line" | "block";

interface BlankState {
  src: string;
  out: string[];
  i: number;
  mode: BlankMode;
  /** Open `{` depth inside the current `${ … }` template hole. */
  brace: number;
  /** Saved `brace` depths for enclosing template holes. */
  tmplStack: number[];
  templates: boolean; // blank the text of templates too, not the code in their holes
  unsure: boolean; // a quote may have been misread, so what follows could be read inside out
  line: { end: number; last: number }; // of the last line with a slash: its end, and up to where both a quote and a slash still follow
}

/** Copy `count` chars verbatim (used for escapes and string bodies). */
function keep(s: BlankState, count: number): void {
  for (let k = 0; k < count; k += 1) s.out[s.i + k] = s.src[s.i + k]!;
  s.i += count;
}

/** Blank `count` chars to spaces. */
function blank(s: BlankState, count: number): void {
  for (let k = 0; k < count; k += 1) s.out[s.i + k] = " ";
  s.i += count;
}

function stepLineComment(s: BlankState, c: string): void {
  if (c === "\n") {
    s.mode = "code";
    keep(s, 1);
  } else blank(s, 1);
}

function stepBlockComment(s: BlankState, c: string, n1: string | undefined): void {
  if (c === "*" && n1 === "/") {
    blank(s, 2);
    s.mode = "code";
  } else if (c === "\n" || c === "\r") keep(s, 1);
  else blank(s, 1);
}

function stepQuoted(s: BlankState, c: string, quote: string): void {
  if (c === "\\" && s.i + 1 < s.src.length) {
    keep(s, 2);
    return;
  }
  if (c === quote) s.mode = "code";
  keep(s, 1);
}

function stepTemplate(s: BlankState, c: string, n1: string | undefined): void {
  if (c === "\\" && s.i + 1 < s.src.length) {
    (s.templates && n1 !== "\n" ? blank : keep)(s, 2);
    return;
  }
  if (c === "$" && n1 === "{") {
    keep(s, 2);
    s.tmplStack.push(s.brace);
    s.brace = 0;
    s.mode = "code";
    return;
  }
  if (c === "`") s.mode = "code";
  (s.templates && c !== "`" && c !== "\n" ? blank : keep)(s, 1);
}

const REGEX_BEFORE = /(?:^|[(,=:[!&|?{};+\-*%~^>]|\b(?:return|typeof|case|in|of|delete|void|throw|do|else|await|yield))\s*$/;
const REGEX_LITERAL = /\/(?![/*])(?:\\.|\[(?:\\.|[^\]\\\n]){0,500}\]|[^/\\\n[])+\//y;

/** Length of the regular expression literal at `i`, or 0. */
function regexAt(src: string, i: number): number {
  REGEX_LITERAL.lastIndex = i;
  return REGEX_LITERAL.exec(src)?.[0].length ?? 0;
}

/** Is the `/` at `i`, before a quote and another `/` on its line, a division or a regular expression? After these characters it is no division. */
function unclearSlash(s: BlankState, regex: number): boolean {
  if (s.i >= s.line.end) {
    const line = /[^\n]*/.exec(s.src.slice(s.i))![0];
    s.line = { end: s.i + line.length, last: s.i + Math.min(line.lastIndexOf("/"), line.search(/["'`][^"'`]*$/)) };
  }
  return s.i < s.line.last && (regex === 0 || !/[(,=:[&|?{;*%~^>]\s*$/.test(s.out.slice(Math.max(0, s.i - 400), s.i).join("")));
}

function stepCode(s: BlankState, c: string, n1: string | undefined): void {
  if (c === "/" && (n1 === "/" || n1 === "*")) {
    blank(s, 2);
    s.mode = n1 === "/" ? "line" : "block";
    return;
  }
  // A regular expression after an operator, a bracket or a keyword: `/[/*]/` starts no comment, `/"/` no string.
  const regex = c === "/" && (REGEX_BEFORE.test(s.out.slice(Math.max(0, s.i - 24), s.i).join("")) ? regexAt(s.src, s.i) : 0);
  if (c === "/" && s.templates && unclearSlash(s, regex || 0)) s.unsure = true;
  if (regex) return keep(s, regex);
  if (c === "'") s.mode = "sq";
  else if (c === '"') s.mode = "dq";
  else if (c === "`") s.mode = "tmpl";
  else if (c === "{") s.brace += 1;
  else if (c === "}" && s.tmplStack.length > 0) {
    if (s.brace === 0) {
      s.mode = "tmpl";
      s.brace = s.tmplStack.pop()!;
    } else s.brace -= 1;
  }
  keep(s, 1);
}

/** Blank real comments with same-length whitespace (newlines kept). Strings/templates are left intact. */
export const blankComments = (source: string): string => scan(source, false).out.join("");

/** The same with the text of templates blanked, or null when a quote may have been misread. JSX text is not read, so its file has no JSX. */
export function blankTemplates(source: string): string | null {
  const s = scan(source, true);
  return s.unsure || ["tmpl", "sq", "dq"].includes(s.mode) ? null : s.out.join("");
}

function scan(source: string, templates: boolean): BlankState {
  const s: BlankState = {
    src: source, out: new Array(source.length), i: 0,
    mode: "code", brace: 0, tmplStack: [],
    templates, unsure: false, line: { end: 0, last: 0 },
  };
  while (s.i < source.length) {
    const c = source[s.i]!;
    const n1 = source[s.i + 1];
    switch (s.mode) {
      case "line":
        stepLineComment(s, c);
        break;
      case "block":
        stepBlockComment(s, c, n1);
        break;
      case "sq":
        stepQuoted(s, c, "'");
        break;
      case "dq":
        stepQuoted(s, c, '"');
        break;
      case "tmpl":
        stepTemplate(s, c, n1);
        break;
      case "code":
        stepCode(s, c, n1);
        break;
      default: {
        const never: never = s.mode;
        throw new Error(`blankComments: unknown mode ${String(never)}`);
      }
    }
  }
  return s;
}

function positionOf(source: string, index: number): { line: number; column: number } {
  const before = source.slice(0, index);
  const line = before.split(/\r?\n/).length;
  const lastNl = before.lastIndexOf("\n");
  return { line, column: index - (lastNl === -1 ? 0 : lastNl + 1) + 1 };
}

function literalSpecifier(arg: string): string | null {
  const plain = LITERAL_ARG_RE.exec(arg);
  if (plain) return plain[2]!;
  const template = TEMPLATE_LITERAL_ARG_RE.exec(arg);
  return template ? template[1]! : null;
}

function collectCallSites(source: string, re: RegExp, literalKind: "dynamic_import" | "require", exprKind: "dynamic_import_expr" | "require_expr", out: ImportSite[]): void {
  re.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(source)) !== null) {
    const arg = (m[1] ?? "").trim();
    if (arg.length === 0) continue;
    const { line, column } = positionOf(source, m.index);
    const spec = literalSpecifier(arg);
    out.push(
      spec !== null
        ? { kind: literalKind, spec, line, column, snippet: m[0] }
        : { kind: exprKind, spec: null, expression: arg, line, column, snippet: m[0] },
    );
  }
}

function extractImportSitesFromPrepared(scrubbed: string): ImportSite[] {
  const sites: ImportSite[] = [];
  IMPORT_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = IMPORT_RE.exec(scrubbed)) !== null) {
    const spec = m[1] ?? m[2];
    if (!spec) continue;
    const { line, column } = positionOf(scrubbed, m.index);
    sites.push({ kind: "static", spec, line, column, snippet: m[0] });
  }
  EXPORT_FROM_RE.lastIndex = 0;
  while ((m = EXPORT_FROM_RE.exec(scrubbed)) !== null) {
    const { line, column } = positionOf(scrubbed, m.index);
    sites.push({ kind: "export_from", spec: m[1]!, line, column, snippet: m[0] });
  }
  collectCallSites(scrubbed, DYNAMIC_IMPORT_RE, "dynamic_import", "dynamic_import_expr", sites);
  collectCallSites(scrubbed, REQUIRE_RE, "require", "require_expr", sites);
  return sites.sort((a, b) => a.line - b.line || a.column - b.column);
}

export function extractImportSites(source: string): ImportSite[] {
  return extractImportSitesFromPrepared(blankComments(source));
}

export function extractImportsWithMeta(source: string): ImportMeta[] {
  const out: ImportMeta[] = [];
  for (const site of extractImportSitesFromPrepared(blankComments(source))) {
    if (site.kind !== "static" || !site.spec) continue;
    out.push({ spec: site.spec, line: site.line, column: site.column, snippet: site.snippet });
  }
  return out;
}

/** `name as alias` yields `alias`; the last `as` wins, matching the previous split-on-as behaviour. Linear: one whitespace split. */
function bindingAfterAs(part: string): string {
  const tokens = part.split(/\s+/).filter((t) => t.length > 0);
  let last = -1;
  for (let i = 0; i < tokens.length; i += 1) if (tokens[i]!.toLowerCase() === "as") last = i;
  if (last === -1 || last === tokens.length - 1) return part.trim();
  return tokens.slice(last + 1).join(" ");
}

function parseNamedBindingParts(raw: string): string[] {
  return raw
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part.length > 0 && !/^type\s/.test(part))
    .map((part) => bindingAfterAs(part));
}

export function extractBindingsFromSnippet(snippet: string): string[] {
  const bindings: string[] = [];
  const mixed = /^import\s+(?:type\s+)?([\w$]+)\s*,\s*\{([^}]+)\}/.exec(snippet);
  if (mixed) {
    bindings.push(mixed[1]!);
    bindings.push(...parseNamedBindingParts(mixed[2]!));
    return bindings;
  }
  const mixedNs = /^import\s+(?:type\s+)?([\w$]+)\s*,\s*\*\s*as\s+([\w$]+)/.exec(snippet);
  if (mixedNs) return [mixedNs[1]!, mixedNs[2]!];
  const named = /^import\s*(?:type\s*)?\{([^{}]+)\}/.exec(snippet);
  if (named) return parseNamedBindingParts(named[1]!);
  const def = /import\s+([\w$]+)\s+from/.exec(snippet);
  if (def) return [def[1]!];
  const ns = /import\s*\*\s*as\s+([\w$]+)/.exec(snippet);
  if (ns) return [ns[1]!];
  return ["__gxtImportLayer"];
}
