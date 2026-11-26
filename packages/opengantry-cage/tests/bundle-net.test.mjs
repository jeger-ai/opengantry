// MSN-0411 (#400 S1.2, A1.3, spec v5.3 G7): the cage bundle reaches no network module, no global fetch or WebSocket,
// and no banned Effect platform module, today and with Effect inlined (probe bundle). The checker itself is proven to
// fail on each kind of violation.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { checkBundle, checkEntry, linkNodeModules, repoRoot } from "../../../scripts/bundle-net-check.mjs";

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
