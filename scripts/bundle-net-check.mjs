#!/usr/bin/env node
// MSN-0411 (#400 S1.2, spec v5.3 G7, ADR-0064 "Network"): the esbuild metafile check for the slim cage and verify
// bundles. It rebuilds a bundle with `metafile: true` into a temp directory and fails when the bundle reaches code that
// can open a network connection:
//   - a bundled input from `ws`, `undici`, `@effect/platform-node`, or a `@effect/platform-node-shared` module outside
//     the six allowed ones (NodeSink, NodeStream and internal/* only as dependencies of those six);
//   - an input importing node:http, node:https, node:http2, node:tls, node:dgram, node:dns or node:net (subpaths and
//     the _http_*/_tls_* aliases included), or an included input calling process.getBuiltinModule on one, except the
//     named-exception files of ADR-0064;
//   - a module from effect's network folders outside the D1 data-module allowlist;
//   - an included input (bytesInOutput > 0) whose source file matches the OWNER-NET-GLOBALS pattern of
//     TARGET_ARCHITECTURE.yaml (global fetch, WebSocket) outside that rule's owners.
// For the real bundles it first proves that the copied build options have not drifted: the rebuilt output must be
// byte-identical to the shipped dist files. A probe bundle uses a generated entry (in the temp dir) that re-exports the
// Effect usage module under test/effect-compat/bundle/ and then the real entry, with `effect` inlined.
//
// CLI: node scripts/bundle-net-check.mjs [cage|verify|all] [--probe] [--json]
import { build } from "esbuild";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import YAML from "yaml";

export const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/** The six allowed `@effect/platform-node-shared` modules (ADR-0064 D1). */
export const PLATFORM_ALLOWED = ["NodeFileSystem", "NodePath", "NodeChildProcessSpawner", "NodeRuntime", "NodeStdio", "NodeTerminal"];
/**
 * Modules the allowed six import themselves (checked in the 4.1.5 dist/: none imports a network built-in). They may be
 * bundled only when every importer is a platform module that is itself allowed; a direct import from our code fails.
 */
export const PLATFORM_TRANSITIVE = ["NodeSink", "NodeStream", "internal/utils", "internal/stream", "internal/nodeChildProcessSpawner"];
export const NET_BUILTINS = ["http", "https", "http2", "tls", "dgram", "dns", "net"];
/**
 * The network built-in a specifier names, or null. `node:` is stripped, a subpath (dns/promises) is judged by its first
 * segment, and Node's internal aliases count as their public module (_http_client and the other _http_* as http,
 * _tls_wrap and _tls_common as tls).
 */
export function netBuiltin(specifier) {
  const first = specifier.replace(/^node:/, "").split("/")[0];
  if (first.startsWith("_http_")) return "http";
  if (first.startsWith("_tls_")) return "tls";
  return NET_BUILTINS.includes(first) ? first : null;
}
/** process.getBuiltinModule("…") naming a network built-in or an internal alias (effect's own async_hooks call passes). */
export const GET_BUILTIN_NET = /getBuiltinModule\s*\(\s*["'`](?:node:)?(https?|http2|tls|net|dgram|dns|_http_\w+|_tls_\w+)\b/g;
export const BANNED_PACKAGES = ["ws", "undici", "@effect/platform-node"];
/**
 * effect's network-capable folders (dist/<folder>/...). Only EFFECT_DATA_MODULES may be bundled from them. sql,
 * persistence and reactivity are not listed: the root barrel reaches them internally and they open no connection.
 */
export const EFFECT_NET_FOLDERS = ["http", "http-api", "net", "rpc", "socket", "cluster", "devtools", "observability", "ai", "chat", "eventlog", "workers", "workflow", "graphql", "jose"];
/** Pure-data modules and internal helpers reachable through effect/Schema (ADR-0064 D1). */
export const EFFECT_DATA_MODULES = [
  "http/Cookies",
  "http/Headers",
  // effect 4.1.6, imported by http/Headers — reviewed 2026-12-02: pure parser, no I/O
  "http/MultipartParser/internal/contentType",
  "http/UrlParams",
  "http/internal/urlParams",
  "net/Dns",
  "net/Host",
  "net/IpInterface",
  "net/IpNetwork",
  "net/NetAddress",
];

/**
 * ADR-0064 named exceptions for node: network built-ins, as repository-relative files. This is a hand copy of the
 * "Network: ADR-0055 upheld" list in .gitagent/out-of-scope/ADR-0064-effect-migration.md and must match it;
 * packages/opengantry-cage/tests/bundle-net.test.mjs checks that every file here is named in the ADR.
 */
export const NET_IMPORT_EXCEPTIONS = {
  "packages/cage/src/sandbox-probe/probe.ts": ["net", "dgram"],
  "packages/missions/src/npm-ci/fetch.ts": ["https", "tls"],
  // Until S2.6 (the local admission broker socket); from S2.6, packages/git/src/broker-socket-live.ts (not platform.ts, which the cage bundles).
  "packages/missions/src/admission/client.ts": ["net"],
  "packages/missions/src/admission/serve.ts": ["net"],
  "packages/git/src/broker-socket-live.ts": ["net"],
};

function loadNetGlobalsRule() {
  const doc = YAML.parse(readFileSync(path.join(repoRoot, "TARGET_ARCHITECTURE.yaml"), "utf8"));
  const rule = (doc.rules ?? []).find((r) => r.id === "OWNER-NET-GLOBALS");
  if (!rule) throw new Error("TARGET_ARCHITECTURE.yaml has no OWNER-NET-GLOBALS rule");
  return { pattern: new RegExp(rule.pattern), owners: new Set(rule.owners) };
}

const cagePkg = path.join(repoRoot, "packages", "opengantry-cage");
const verifyPkg = path.join(repoRoot, "packages", "opengantry-verify");
const probeDir = path.join(repoRoot, "test", "effect-compat", "bundle");

// Copied from packages/opengantry-cage/build.mjs (byte identity with the shipped bundle proves they match).
const cageOptions = () => ({
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node24",
  external: ["commander"],
  minifyWhitespace: true,
  minifySyntax: true,
  minifyIdentifiers: false,
  legalComments: "eof",
  logLevel: "warning",
  banner: {
    js: [
      "// @jeger-ai/opengantry-cage — bundled from github.com/jeger-ai/opengantry src/cli and packages/ (Apache-2.0).",
      "// Inlined third-party modules keep their license notices at the end of this file.",
      "import { createRequire as __cageCreateRequire } from 'node:module';",
      "const require = __cageCreateRequire(import.meta.url);",
    ].join("\n"),
  },
});

// Copied from packages/opengantry-verify/build.mjs.
const verifyOptions = () => ({
  bundle: true,
  splitting: true,
  chunkNames: "chunks/[name]-[hash]",
  platform: "node",
  format: "esm",
  target: "node24",
  external: ["commander", "sigstore"],
  minifyWhitespace: true,
  minifySyntax: true,
  minifyIdentifiers: true,
  keepNames: true,
  legalComments: "eof",
  logLevel: "warning",
  footer: {
    js: [`/*! Inlined: yaml, ISC license.\n${readFileSync(path.join(repoRoot, "node_modules", "yaml", "LICENSE"), "utf8").trim()}\n*/`].join("\n"),
  },
  banner: {
    js: [
      "// @jeger-ai/opengantry-verify — bundled from github.com/jeger-ai/opengantry src/cli and packages/ (Apache-2.0).",
      "// Inlined third-party modules keep their license notices at the end of this file.",
      "import { createRequire as __verifyCreateRequire } from 'node:module';",
      "const require = __verifyCreateRequire(import.meta.url);",
    ].join("\n"),
  },
});

/**
 * The bundle configurations. `shipped` maps output paths (relative to the output dir) to the shipped files; for verify
 * the set is every .js file under dist/ (entries and chunks).
 */
export const BUNDLES = {
  cage: {
    absWorkingDir: cagePkg,
    options: cageOptions,
    entries: { "opengantry-cage": path.join(repoRoot, "src", "cli", "cage-bin.ts") },
    probeEffects: { "opengantry-cage": path.join(probeDir, "cage-effects.ts") },
    outfile: "opengantry-cage.js",
    shippedDir: path.join(cagePkg, "dist", "packages", "cage", "src"),
    shippedFiles: () => ["opengantry-cage.js"],
    /** The file a user runs as `gantry-cage` (resolves commander from the repository node_modules). */
    bin: path.join(cagePkg, "dist", "cli", "index.js"),
  },
  verify: {
    absWorkingDir: verifyPkg,
    options: verifyOptions,
    entries: { cli: path.join(repoRoot, "src", "cli", "verify-bin.ts"), index: path.join(repoRoot, "src", "cli", "verify-lib.ts") },
    probeEffects: { cli: path.join(probeDir, "verify-cli-effects.ts"), index: path.join(probeDir, "verify-index-effects.ts") },
    shippedDir: path.join(verifyPkg, "dist"),
    shippedFiles: () => listJs(path.join(verifyPkg, "dist")),
  },
};

function listJs(dir, base = dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== "types") out.push(...listJs(abs, base));
    } else if (entry.name.endsWith(".js")) out.push(path.relative(base, abs).split(path.sep).join("/"));
  }
  return out.sort();
}

/**
 * The probe entries, generated next to the output: each re-exports its Effect usage module under
 * test/effect-compat/bundle/ first (so that code is evaluated before the real entry runs), then the real entry.
 */
function writeProbeEntries(cfg, outDir) {
  const dir = path.join(outDir, "probe-entry");
  mkdirSync(dir, { recursive: true });
  const entryPoints = {};
  for (const [key, real] of Object.entries(cfg.entries)) {
    const file = path.join(dir, `${key}.mjs`);
    writeFileSync(file, `export * from ${JSON.stringify(cfg.probeEffects[key])};\nexport * from ${JSON.stringify(real)};\n`);
    entryPoints[key] = file;
  }
  return entryPoints;
}

/**
 * Build `name` (real or probe) into `outDir` with a metafile. Returns the metafile and the written .js files.
 * @param {"cage"|"verify"} name
 */
export async function buildBundle(name, { probe = false, outDir }) {
  const cfg = BUNDLES[name];
  if (!cfg) throw new Error(`unknown bundle ${name}`);
  const entryPoints = probe ? writeProbeEntries(cfg, outDir) : cfg.entries;
  const placement = cfg.outfile ? { outfile: path.join(outDir, cfg.outfile) } : { outdir: outDir };
  const result = await build({ ...cfg.options(), entryPoints: cfg.outfile ? Object.values(entryPoints) : entryPoints, ...placement, absWorkingDir: cfg.absWorkingDir, metafile: true });
  return { metafile: result.metafile, absWorkingDir: cfg.absWorkingDir, files: listJs(outDir) };
}

function repoRel(absWorkingDir, p) {
  return path.relative(repoRoot, path.resolve(absWorkingDir, p)).split(path.sep).join("/");
}

function packageOf(rel) {
  const i = rel.lastIndexOf("node_modules/");
  if (i < 0) return null;
  const rest = rel.slice(i + "node_modules/".length).split("/");
  const name = rest[0].startsWith("@") ? `${rest[0]}/${rest[1]}` : rest[0];
  const sub = rest.slice(rest[0].startsWith("@") ? 2 : 1).join("/");
  return { name, sub };
}

function platformModule(sub) {
  // dist/NodeFileSystem.js -> NodeFileSystem; dist/internal/utils.js -> internal/utils
  const m = /^dist\/(.+)\.js$/.exec(sub);
  return m ? m[1] : sub;
}

/**
 * Analyse an esbuild metafile. Returns { problems, inputs, included, effectInputs }.
 * Paths in the result are repository-relative.
 */
export function analyseMetafile(metafile, absWorkingDir) {
  const rule = loadNetGlobalsRule();
  const problems = [];
  const inputs = Object.keys(metafile.inputs).filter((p) => !p.includes(":"));
  const included = new Map();
  for (const out of Object.values(metafile.outputs)) {
    for (const [p, v] of Object.entries(out.inputs)) included.set(p, (included.get(p) ?? 0) + v.bytesInOutput);
  }
  // importers of each input, for the transitive platform rule
  const importers = new Map();
  for (const p of inputs) {
    for (const imp of metafile.inputs[p].imports) {
      if (imp.external) continue;
      if (!importers.has(imp.path)) importers.set(imp.path, []);
      importers.get(imp.path).push(p);
    }
  }
  const isAllowedPlatform = (p) => {
    const pkg = packageOf(repoRel(absWorkingDir, p));
    return pkg?.name === "@effect/platform-node-shared" && PLATFORM_ALLOWED.includes(platformModule(pkg.sub));
  };
  const platformOk = (p, seen = new Set()) => {
    if (isAllowedPlatform(p)) return true;
    const pkg = packageOf(repoRel(absWorkingDir, p));
    if (pkg?.name !== "@effect/platform-node-shared" || !PLATFORM_TRANSITIVE.includes(platformModule(pkg.sub))) return false;
    if (seen.has(p)) return true;
    seen.add(p);
    const by = importers.get(p) ?? [];
    return by.length > 0 && by.every((q) => platformOk(q, seen));
  };

  for (const p of inputs) {
    const rel = repoRel(absWorkingDir, p);
    const pkg = packageOf(rel);
    if (pkg && BANNED_PACKAGES.includes(pkg.name)) problems.push(`banned package bundled: ${rel}`);
    if (pkg?.name === "effect") {
      const mod = platformModule(pkg.sub);
      if (EFFECT_NET_FOLDERS.includes(mod.split("/")[0]) && !EFFECT_DATA_MODULES.includes(mod)) {
        problems.push(`effect network module outside the nine D1 data modules bundled: ${rel}`);
      }
    }
    if (pkg?.name === "@effect/platform-node-shared" && !platformOk(p)) {
      problems.push(`@effect/platform-node-shared module outside the allowlist bundled: ${rel}`);
    }
    for (const imp of metafile.inputs[p].imports) {
      const spec = imp.path.replace(/^node:/, "");
      const builtin = netBuiltin(spec);
      if (imp.external && builtin) {
        const allowed = NET_IMPORT_EXCEPTIONS[rel] ?? [];
        if (!allowed.includes(builtin)) problems.push(`network built-in node:${spec} imported by ${rel} (not a named exception)`);
      }
      if (imp.external && BANNED_PACKAGES.some((b) => imp.path === b || imp.path.startsWith(`${b}/`))) {
        problems.push(`banned package ${imp.path} imported (external) by ${rel}`);
      }
    }
    const abs = path.resolve(absWorkingDir, p);
    if ((included.get(p) ?? 0) > 0 && existsSync(abs)) {
      const source = readFileSync(abs, "utf8");
      if (!rule.owners.has(rel) && rule.pattern.test(source)) {
        problems.push(`global fetch or WebSocket (OWNER-NET-GLOBALS) in included input ${rel}`);
      }
      for (const [, name] of source.matchAll(GET_BUILTIN_NET)) {
        const builtin = netBuiltin(name);
        if (!(NET_IMPORT_EXCEPTIONS[rel] ?? []).includes(builtin)) {
          problems.push(`process.getBuiltinModule naming a network built-in in ${rel}: node:${name} (not a named exception)`);
        }
      }
    }
  }
  const effectInputs = inputs.map((p) => repoRel(absWorkingDir, p)).filter((rel) => packageOf(rel)?.name === "effect");
  return { problems, inputs: inputs.map((p) => repoRel(absWorkingDir, p)), included: [...included].filter(([, b]) => b > 0).length, effectInputs };
}

/**
 * Rebuild and check one bundle. For the real bundle, byte identity with the shipped dist files is checked first.
 * Returns { name, probe, identical, problems, outputs: [{ file, bytes, abs }], effectInputs, outDir }.
 * The temp output dir is removed unless `keep` is set (then the caller removes `outDir`).
 */
export async function checkBundle(name, { probe = false, keep = false } = {}) {
  const outDir = mkdtempSync(path.join(os.tmpdir(), `bundle-net-${name}-${probe ? "probe" : "real"}-`));
  try {
    const { metafile, absWorkingDir, files } = await buildBundle(name, { probe, outDir });
    const cfg = BUNDLES[name];
    const problems = [];
    let identical = null;
    if (!probe) {
      const shipped = cfg.shippedFiles();
      identical = shipped.length === files.length && shipped.every((f, i) => f === files[i]);
      if (!identical) problems.push(`rebuilt ${name} outputs [${files.join(", ")}] differ from shipped [${shipped.join(", ")}]`);
      for (const f of files) {
        const shippedFile = path.join(cfg.shippedDir, f);
        if (!existsSync(shippedFile) || !readFileSync(shippedFile).equals(readFileSync(path.join(outDir, f)))) {
          identical = false;
          problems.push(`rebuilt ${name} ${f} is not byte-identical to the shipped file (build options drifted, or dist is stale: run npm run build)`);
        }
      }
    }
    const analysis = analyseMetafile(metafile, absWorkingDir);
    problems.push(...analysis.problems);
    if (probe && analysis.effectInputs.length === 0) problems.push(`probe ${name} bundle has no effect inputs (effect was not inlined)`);
    const outputs = files.map((f) => ({ file: f, abs: path.join(outDir, f), bytes: statSync(path.join(outDir, f)).size }));
    return { name, probe, identical, problems, outputs, effectInputs: analysis.effectInputs, inputs: analysis.inputs, outDir: keep ? outDir : null };
  } finally {
    if (!keep) rmSync(outDir, { recursive: true, force: true });
  }
}

/**
 * Make a temp output dir runnable: its externals (commander, zod, sigstore) resolve through a node_modules symlink to
 * the repository's. rmSync on the dir removes the link, not its target.
 */
export function linkNodeModules(dir) {
  const link = path.join(dir, "node_modules");
  if (!existsSync(link)) symlinkSync(path.join(repoRoot, "node_modules"), link, "dir");
  return link;
}

/**
 * Check an arbitrary entry with the cage options (used by the negative tests). `nodePaths` lets a temp entry resolve
 * packages from the repository node_modules.
 */
export async function checkEntry(entryFile) {
  const outDir = mkdtempSync(path.join(os.tmpdir(), "bundle-net-entry-"));
  try {
    const absWorkingDir = path.dirname(entryFile);
    const result = await build({
      ...cageOptions(),
      logLevel: "silent",
      entryPoints: [entryFile],
      outfile: path.join(outDir, "entry.js"),
      absWorkingDir,
      nodePaths: [path.join(repoRoot, "node_modules")],
      metafile: true,
    });
    return analyseMetafile(result.metafile, absWorkingDir);
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
}

async function main(argv) {
  const json = argv.includes("--json");
  const probe = argv.includes("--probe");
  const target = argv.find((a) => !a.startsWith("--")) ?? "all";
  const names = target === "all" ? Object.keys(BUNDLES) : [target];
  let failed = false;
  const results = [];
  for (const name of names) {
    const r = await checkBundle(name, { probe });
    results.push(r);
    failed ||= r.problems.length > 0;
    if (!json) {
      const label = `${name}${probe ? " (probe)" : ""}`;
      const bytes = r.outputs.reduce((s, o) => s + o.bytes, 0);
      const ident = r.identical === null ? "" : `, byte-identical to shipped: ${r.identical}`;
      console.log(`bundle-net-check ${label}: ${r.problems.length === 0 ? "OK" : "FAIL"} — ${r.inputs.length} inputs, ${r.effectInputs.length} from effect, ${bytes} bytes${ident}`);
      for (const p of r.problems) console.log(`  - ${p}`);
    }
  }
  if (json) console.log(JSON.stringify(results.map(({ outDir, ...r }) => r), null, 2));
  return failed ? 1 : 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2));
}
