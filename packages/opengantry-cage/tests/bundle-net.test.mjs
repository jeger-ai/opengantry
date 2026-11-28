// MSN-0411 (#400 S1.2, A1.3, spec v5.3 G7): the cage bundle reaches no network module, no global fetch or WebSocket,
// and no banned Effect platform module, today and with Effect inlined (probe bundle). The checker itself is proven to
// fail on each kind of violation.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { checkBundle, checkEntry, linkNodeModules, NET_IMPORT_EXCEPTIONS, repoRoot } from "../../../scripts/bundle-net-check.mjs";

test("real cage bundle: rebuilt byte-identical to the shipped bundle, and network-clean", async () => {
  const r = await checkBundle("cage");
  assert.equal(r.identical, true, r.problems.join("\n"));
  assert.deepEqual(r.problems, []);
  assert.ok(r.inputs.length > 50, "metafile lists the bundle inputs");
});

test("probe cage bundle: effect inlined, network-clean, and gantry-cage --help still runs", async () => {
  const r = await checkBundle("cage", { probe: true, keep: true });
  try {
    assert.deepEqual(r.problems, []);
    assert.ok(r.effectInputs.includes("node_modules/effect/dist/Effect.js"), "effect runtime is inlined");
    assert.ok(r.effectInputs.includes("node_modules/effect/dist/cli/Command.js"), "effect/cli is inlined");
    assert.ok(
      r.inputs.includes("node_modules/@effect/platform-node-shared/dist/NodeChildProcessSpawner.js"),
      "the async git layer's platform module is inlined",
    );
    linkNodeModules(r.outDir);
    const help = spawnSync(process.execPath, [path.join(r.outDir, "opengantry-cage.js"), "--help"], { encoding: "utf8" });
    assert.equal(help.status, 0, help.stderr);
    assert.match(help.stdout, /gantry-cage/);
  } finally {
    rmSync(r.outDir, { recursive: true, force: true });
  }
});

function withEntry(source, fn) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "bundle-net-neg-"));
  const file = path.join(dir, "entry.mjs");
  writeFileSync(file, source);
  return fn(file).finally(() => rmSync(dir, { recursive: true, force: true }));
}

const NEGATIVE = [
  ["node:http import", 'import http from "node:http";\nconsole.log(http.STATUS_CODES[200]);\n', /node:http imported by/],
  ["node:dns import", 'import { lookup } from "node:dns";\nconsole.log(typeof lookup);\n', /node:dns imported by/],
  ["node:dns/promises import", 'import { lookup } from "node:dns/promises";\nconsole.log(typeof lookup);\n', /node:dns\/promises imported by/],
  ["bare dns/promises import", 'import { lookup } from "dns/promises";\nconsole.log(typeof lookup);\n', /node:dns\/promises imported by/],
  ["node:http2 import", 'import http2 from "node:http2";\nconsole.log(typeof http2.connect);\n', /node:http2 imported by/],
  ["the internal alias _http_client", 'import client from "_http_client";\nconsole.log(typeof client);\n', /node:_http_client imported by/],
  ["the internal alias node:_tls_wrap", 'import wrap from "node:_tls_wrap";\nconsole.log(typeof wrap);\n', /node:_tls_wrap imported by/],
  [
    "process.getBuiltinModule(\"node:net\")",
    'const net = process.getBuiltinModule("node:net");\nconsole.log(typeof net.connect);\n',
    /getBuiltinModule naming a network built-in in .*entry\.mjs: node:net/,
  ],
  ["process.getBuiltinModule('_http_agent')", "console.log(typeof process.getBuiltinModule('_http_agent'));\n", /getBuiltinModule naming a network built-in/],
  ["global fetch", 'const r = await fetch("https://example.invalid");\nconsole.log(r.status);\n', /OWNER-NET-GLOBALS/],
  ["globalThis.fetch", "console.log(typeof globalThis.fetch);\n", /OWNER-NET-GLOBALS/],
  ["WebSocket", "console.log(typeof WebSocket);\n", /OWNER-NET-GLOBALS/],
  [
    "@effect/platform-node-shared/NodeSocket",
    'import * as NodeSocket from "@effect/platform-node-shared/NodeSocket";\nconsole.log(Object.keys(NodeSocket).length);\n',
    /outside the allowlist bundled: node_modules\/@effect\/platform-node-shared\/dist\/NodeSocket\.js/,
  ],
  [
    "a direct NodeStream specifier, which only the six may reach",
    'import * as NodeStream from "@effect/platform-node-shared/NodeStream";\nconsole.log(Object.keys(NodeStream).length);\n',
    /outside the allowlist bundled: node_modules\/@effect\/platform-node-shared\/dist\/NodeStream\.js/,
  ],
  ["ws", 'import { WebSocketServer } from "ws";\nconsole.log(typeof WebSocketServer);\n', /banned package bundled: node_modules\/ws\//],
];

for (const [label, source, expected] of NEGATIVE) {
  test(`checker fails on ${label}`, () =>
    withEntry(source, async (file) => {
      const r = await checkEntry(file);
      assert.ok(r.problems.some((p) => expected.test(p)), `expected ${expected} in:\n${r.problems.join("\n")}`);
    }));
}

test("checker accepts the named exceptions and the allowed platform modules", () =>
  withEntry(
    [
      `import * as probe from ${JSON.stringify(path.join(repoRoot, "packages/cage/src/sandbox-probe/probe.ts"))};`,
      'import * as NodeChildProcessSpawner from "@effect/platform-node-shared/NodeChildProcessSpawner";',
      'import * as NodeStdio from "@effect/platform-node-shared/NodeStdio";',
      "console.log(Object.keys(probe).length, Object.keys(NodeChildProcessSpawner).length, Object.keys(NodeStdio).length);",
      "",
    ].join("\n"),
    async (file) => {
      const r = await checkEntry(file);
      assert.deepEqual(r.problems, []);
      assert.ok(r.inputs.includes("packages/cage/src/sandbox-probe/probe.ts"));
      assert.ok(r.inputs.includes("node_modules/@effect/platform-node-shared/dist/NodeStream.js"));
    },
  ));

test("every named exception in the checker is named in ADR-0064's Network section, with its built-ins", () => {
  const adr = readFileSync(path.join(repoRoot, ".gitagent/out-of-scope/ADR-0064-effect-migration.md"), "utf8");
  const section = adr.slice(adr.indexOf("### Network"), adr.indexOf("S3.8 adds the whole-tree"));
  assert.ok(section.length > 100, "ADR-0064 Network section found");
  // file (without the packages/ prefix) -> the ADR line naming it; `a/{b,c}.ts` names a/b.ts and a/c.ts
  const named = new Map();
  for (const line of section.split("\n")) {
    for (const [, token] of line.matchAll(/`([^`]+\.ts)`/g)) {
      const brace = /^(.*)\{([^}]+)\}(.*)$/.exec(token);
      for (const t of brace ? brace[2].split(",").map((x) => brace[1] + x + brace[3]) : [token]) named.set(t.replace(/^packages\//, ""), line);
    }
  }
  for (const [file, builtins] of Object.entries(NET_IMPORT_EXCEPTIONS)) {
    const line = named.get(file.replace(/^packages\//, ""));
    assert.ok(line, `${file} is not named in ADR-0064's Network section`);
    for (const b of builtins) assert.ok(line.includes(`node:${b}`), `ADR-0064 does not name node:${b} for ${file}`);
  }
});

// An effect bump that pulls a new top-level folder into the bundle fails here visibly (ADR-0064 Network, MSN-0411).
test("probe cage bundle: the exact set of top-level effect folders", async () => {
  const r = await checkBundle("cage", { probe: true });
  const folders = new Set(
    r.effectInputs.map((i) => {
      const rest = i.slice("node_modules/effect/dist/".length).split("/");
      return rest.length > 1 ? rest[0] : "(root modules)";
    }),
  );
  assert.deepEqual([...folders].sort(), ["(root modules)", "cli", "crypto", "encoding", "http", "internal", "net", "persistence", "process", "reactivity", "sql"]);
});
