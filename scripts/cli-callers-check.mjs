#!/usr/bin/env node
// MSN-0493 (#400 S6.6, G13): every gantry, gantry-cage and gantry-verify call in our hooks, scripts, workflows,
// templates, docs, READMEs and examples uses a command and flags that exist.
//
//   node scripts/cli-callers-check.mjs [--root <repository>] [--also <source folder>]   (after npm run build)
//
// Calls are read from shell and YAML files (comments left out) and from fenced blocks and code spans in Markdown, and
// parsed by the real command tree; a step in front of every handler stops the run, so nothing is executed. An unknown
// command or flag fails, and so does a cage command without `--`. A missing argument or value does not: docs name
// commands without them. Placeholders (<path>, ${{ … }}, $VAR, …) stand for any value. scripts/cli-callers.allow lists
// text that is not a call, or names a removed command on purpose, each with its reason; an entry nothing needs fails.
// Left out: changelog, release notes, docs/archive, missions, ADRs, the executor log and test data, which are records.
// --also reads the string literals of another repository's sources (OpenHangar's companion branch, S6.7).
import { execFileSync } from "node:child_process";
import console from "node:console";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { Cause, Effect, Exit, Layer } from "effect";
import { CliConfig, CliOutput, Command, GlobalFlag } from "effect/cli";
import { cageBinCommand } from "../dist/cli/effect-cli/cage.js";
import { cageBinArgv, normalizeArgv, verifyBinArgv } from "../dist/cli/effect-cli/argv.js";
import { gantryCommand } from "../dist/cli/effect-cli/root.js";
import { verifyBinCommand } from "../dist/cli/effect-cli/verify-contract.js";
import { CliPlatformLive } from "../dist/packages/git/src/cli-platform.js";

const HERE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ALLOW = "scripts/cli-callers.allow";
const CALLERS = /\.(md|mdc|sh|ya?ml)$|(^|\/)\.githooks\//;
const RECORDS = /(^|\/)(CHANGELOG|EXECUTOR_LOG)\.md$|^docs\/reference\/release-notes\.md$|^docs\/archive\/|^\.gitagent\/(missions|runs|out-of-scope)\/|^test\/|\/tests\//;
const SOURCES = /\.(ts|tsx|js|mjs|cjs)$/;
const PLACEHOLDER = "PLACEHOLDER";

/** The start of a call and the bin it runs. `npm run gantry --` and the build's own path are gantry too. */
const CALL =
  /(?<![\w@/.-])(?:(?<bin>gantry-cage|opengantry-cage|gantry-verify|gantry)|(?<npx>npx (?:-y |--yes )?@jeger-ai\/opengantry(?<slim>-cage|-verify)?(?:@[^\s"'`]+)?)|(?<local>node (?:\.\/)?dist\/cli\/index\.js|"\$\{GANTRY\[@\]\}"|"\$_gxt_gantry"))(?=\s+[-a-z<"$[])/g;

const parsed = { _tag: "Parsed" };
const stopped = (command) => Command.provideEffectDiscard(command, Effect.fail(parsed));
const BINS = {
  gantry: { command: stopped(gantryCommand), argv: normalizeArgv },
  "gantry-cage": { command: stopped(cageBinCommand), argv: cageBinArgv },
  "gantry-verify": { command: stopped(verifyBinCommand), argv: verifyBinArgv },
};
const Quiet = Layer.mergeAll(CliPlatformLive, CliConfig.layer({ builtIns: [GlobalFlag.Help, GlobalFlag.Version] }), CliOutput.layerPresenter({ present: () => Effect.void }));

/** What is wrong with `words` after the bin, as text; empty when the commands and flags exist. */
async function problems(bin, words) {
  let argv;
  try {
    argv = BINS[bin].argv(words);
  } catch (e) {
    return [e.message]; // argv.ts refuses a cage command without `--`
  }
  const exit = await Effect.runPromiseExit(Effect.provide(Command.runWith(BINS[bin].command, { version: "0.0.0" })(argv), Quiet));
  if (Exit.isSuccess(exit)) return [];
  const failure = Cause.findErrorOption(exit.cause);
  if (failure._tag !== "Some") throw new Error(`parsing "${bin} ${words.join(" ")}" died: ${Cause.pretty(exit.cause)}`);
  if (failure.value === parsed) return [];
  const errors = failure.value._tag === "ShowHelp" ? failure.value.errors : [failure.value];
  return errors.filter((e) => ["UnknownSubcommand", "UnrecognizedOption"].includes(e._tag) && !e.message.includes(PLACEHOLDER)).map((e) => e.message.split("\n")[0]);
}

/** The words of a call: quotes and escapes resolved, up to an unquoted separator, redirection or comment. */
function words(text) {
  const out = [];
  let word = null;
  let quote = null;
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i];
    if (quote !== null) {
      if (c === quote) quote = null;
      else word += c;
    } else if (c === '"' || c === "'") {
      quote = c;
      word ??= "";
    } else if (/\s/.test(c)) {
      if (word !== null) out.push(word);
      word = null;
    } else if ("|;&<>()`".includes(c) || (c === "#" && word === null)) break;
    else word = (word ?? "") + (c === "\\" ? (text[(i += 1)] ?? "") : c);
  }
  if (word !== null) out.push(word);
  return out.map((w) => (/^\$/.test(w) || /^(…|\.\.\.)$/.test(w) ? PLACEHOLDER : w.replace(/[.,:;]+$/, ""))).filter((w) => w !== "");
}

/** The quote `before` leaves open: a call inside a quoted string ends with it. An apostrophe in a word is no quote. */
function openQuote(before) {
  let quote = null;
  for (const m of before.matchAll(/(\w?)(["'])/g)) {
    if (m[2] === quote) quote = null;
    else if (quote === null && !(m[2] === "'" && m[1] !== "")) quote = m[2];
  }
  return quote;
}

/** Placeholders and the brackets around optional parts, which are notation and not part of a call. */
const notation = (text) =>
  text
    .replace(/\$\{\{.*?\}\}/g, PLACEHOLDER)
    .replace(/<[^<>\n|]*(\|[^<>\n]*)?>/g, PLACEHOLDER)
    .replace(/(^|\s)\[+(?=[-\w.])/g, "$1 ")
    .replace(/(?<=\S)\]+(?=\s|\]|$)/g, " ");

/** [line, text] pairs a call can stand in. */
function snippets(file, text) {
  const joined = (lines, keep) => {
    const out = [];
    let held = null;
    lines.forEach((line, i) => {
      if (!keep(line, i)) return;
      const [at, before] = held ?? [i + 1, ""];
      held = line.endsWith("\\") ? [at, `${before}${line.slice(0, -1)} `] : null;
      if (held === null) out.push([at, before + line]);
    });
    return out;
  };
  const lines = text.split("\n");
  if (SOURCES.test(file)) return lines.flatMap((line, i) => [...line.matchAll(/(["'`])((?:\\.|(?!\1).)*)\1/g)].map((m) => [i + 1, m[2]]));
  if (!/\.mdc?$/.test(file)) return joined(lines, (line) => !/^\s*#/.test(line));
  const fenced = new Set();
  let fence = null;
  lines.forEach((line, i) => {
    const mark = /^\s*(`{3,}|~{3,})/.exec(line)?.[1];
    if (mark === undefined) return void (fence !== null && fenced.add(i));
    fence = fence === null ? mark : line.trim().startsWith(fence) ? null : fence;
  });
  const spans = lines.flatMap((line, i) => (fenced.has(i) ? [] : [...line.matchAll(/(`+)(.+?)\1(?!`)/g)].map((m) => [i + 1, m[2]])));
  return [...joined(lines, (_, i) => fenced.has(i)), ...spans];
}

function* calls(file, text) {
  for (const [line, raw] of snippets(file, text)) {
    const snippet = notation(raw);
    for (const m of snippet.matchAll(CALL)) {
      const { bin, slim } = m.groups;
      const name = (bin ?? (slim ? `gantry${slim}` : "gantry")).replace(/^opengantry-/, "gantry-");
      const rest = snippet.slice(m.index + m[0].length);
      const quote = openQuote(snippet.slice(0, m.index));
      const end = quote === null ? -1 : rest.indexOf(quote);
      let list = words(end < 0 ? rest : rest.slice(0, end));
      if (/npm run $/.test(snippet.slice(0, m.index)) && list[0] === "--") list = list.slice(1);
      if (list.length > 0) yield { file, line, bin: name, words: list, text: [name, ...list].join(" ") };
    }
  }
}

/** `text :: reason` lines; `text` is the start of a call as this script prints it. */
function allowances(root) {
  const file = path.join(root, ALLOW);
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, "utf8")
    .split("\n")
    .filter((l) => l.trim() !== "" && !l.startsWith("#"))
    .map((l) => {
      const [text, reason] = l.split(" :: ").map((p) => p.trim());
      if (!text || !reason) throw new Error(`${ALLOW}: "${l}" is not "<text> :: <reason>"`);
      return { text, used: false };
    });
}

const option = (name) => {
  const at = process.argv.indexOf(name);
  return at < 0 ? null : path.resolve(process.argv[at + 1] ?? "");
};
const tracked = (dir) => execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], { cwd: dir, encoding: "utf8" }).split("\0").filter((f) => f !== "" && fs.existsSync(path.join(dir, f)));

const root = option("--root") ?? HERE;
const also = option("--also");
const allowed = allowances(root);
const read = (dir, pattern) => tracked(dir).filter((f) => pattern.test(f) && !RECORDS.test(f)).flatMap((f) => [...calls(f, fs.readFileSync(path.join(dir, f), "utf8"))]);
const found = [...read(root, CALLERS), ...(also === null ? [] : read(also, SOURCES))];
const failures = [];
for (const call of found) {
  const wrong = await problems(call.bin, call.words);
  if (wrong.length === 0) continue;
  const entry = allowed.find((a) => call.text === a.text || call.text.startsWith(`${a.text} `));
  if (entry) entry.used = true;
  else failures.push(`${call.file}:${call.line}: ${call.text}\n    ${wrong.join("\n    ")}`);
}
for (const a of allowed) if (!a.used) failures.push(`${ALLOW}: "${a.text}" matches no failing call any more; remove it`);
if (found.length === 0) failures.push("no gantry call found: the extraction or the root is wrong");
if (failures.length > 0) {
  console.error(`cli-callers-check: ${String(failures.length)} problem(s)\n${failures.join("\n")}`);
  console.error(`cli-callers-check: fix the call, or list text that is not a call in ${ALLOW} with its reason`);
}
process.exit(failures.length > 0 ? 1 : (console.log(`cli-callers-check: OK (${String(found.length)} calls)`), 0));
