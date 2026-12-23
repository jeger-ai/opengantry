// MSN-0411 (#400 S1.2, A1.3, spec v5.3 G7 and §5): the verify bundle (both entries and every shared chunk) reaches no
// network module, no global fetch or WebSocket and no banned Effect platform module, today and with Effect inlined
// plus the Effect, Exit, Layer and Cause re-exports (probe bundle). The checker is proven to fail on a violation.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { checkBundle, checkEntry, linkNodeModules } from "../../../scripts/bundle-net-check.mjs";

test("real verify bundle: every output rebuilt byte-identical to dist/, and network-clean", async () => {
  const r = await checkBundle("verify");
  assert.equal(r.identical, true, r.problems.join("\n"));
  assert.deepEqual(r.problems, []);
  assert.ok(r.outputs.some((o) => o.file === "index.js") && r.outputs.some((o) => o.file === "cli.js"));
  assert.ok(r.outputs.some((o) => o.file.startsWith("chunks/")), "shared chunks are compared too");
});

test("probe verify bundle: effect inlined, runtime re-exported from index.js, network-clean, bin still runs", async () => {
  const r = await checkBundle("verify", { probe: true, keep: true });
  try {
    assert.deepEqual(r.problems, []);
    for (const mod of ["Effect", "Exit", "Layer", "Cause", "Schema"]) {
      assert.ok(r.effectInputs.includes(`node_modules/effect/dist/${mod}.js`), `effect/${mod} is inlined`);
    }
    linkNodeModules(r.outDir);
    const index = pathToFileURL(path.join(r.outDir, "index.js")).href;
    const code =
      "import * as lib from " +
      JSON.stringify(index) +
      ";\nconst names = ['Effect', 'Exit', 'Layer', 'Cause'].filter((n) => typeof lib[n] === 'object' && lib[n] !== null);\n" +
      "const ran = lib.Effect.runSync(lib.Effect.succeed(41).pipe(lib.Effect.map((n) => n + 1)));\n" +
      "console.log(JSON.stringify({ names, ran, runVerifyContractEffect: typeof lib.runVerifyContractEffect }));\n";
    const lib = spawnSync(process.execPath, ["--input-type=module", "-e", code], { encoding: "utf8" });
    assert.equal(lib.status, 0, lib.stderr);
    assert.deepEqual(JSON.parse(lib.stdout.trim()), { names: ["Effect", "Exit", "Layer", "Cause"], ran: 42, runVerifyContractEffect: "function" });
    const help = spawnSync(process.execPath, [path.join(r.outDir, "cli.js"), "--help"], { encoding: "utf8" });
    assert.equal(help.status, 0, help.stderr);
    assert.match(help.stdout, /gantry-verify/);
  } finally {
    rmSync(r.outDir, { recursive: true, force: true });
  }
});

test("checker fails on an Effect network module reached through the package's ./* export", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "bundle-net-neg-"));
  try {
    const file = path.join(dir, "entry.mjs");
    writeFileSync(file, 'import * as Fetch from "effect/http/FetchHttpClient";\nconsole.log(Object.keys(Fetch).length);\n');
    const r = await checkEntry(file);
    assert.ok(
      r.problems.some((p) => /OWNER-NET-GLOBALS\) in included input node_modules\/effect\/dist\/http\/FetchHttpClient\.js/.test(p)),
      r.problems.join("\n"),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ADR-0064 D1: from effect's network folders only the nine data modules that effect/Schema loads (plus their internal
// urlParams helper) may be bundled; any other module there fails by that rule, whatever it imports.
for (const spec of ["effect/socket/Socket", "effect/http/HttpClient", "effect/rpc/RpcClient"]) {
  test(`checker fails on ${spec} by the D1 data-module rule`, async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "bundle-net-neg-"));
    try {
      const file = path.join(dir, "entry.mjs");
      writeFileSync(file, `import * as M from ${JSON.stringify(spec)};\nconsole.log(Object.keys(M).length);\n`);
      const r = await checkEntry(file);
      const mod = `node_modules/effect/dist/${spec.slice("effect/".length)}.js`;
      assert.ok(
        r.problems.includes(`effect network module outside the nine D1 data modules bundled: ${mod}`),
        r.problems.join("\n"),
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
}

test("probe bundles carry only the D1 data modules from effect's network folders", async () => {
  const r = await checkBundle("verify", { probe: true });
  const net = r.effectInputs.filter((i) => /^node_modules\/effect\/dist\/(http|net)\//.test(i)).sort();
  assert.deepEqual(net, [
    "node_modules/effect/dist/http/Cookies.js",
    "node_modules/effect/dist/http/Headers.js",
    "node_modules/effect/dist/http/MultipartParser/internal/contentType.js",
    "node_modules/effect/dist/http/UrlParams.js",
    "node_modules/effect/dist/http/internal/urlParams.js",
    "node_modules/effect/dist/net/Dns.js",
    "node_modules/effect/dist/net/Host.js",
    "node_modules/effect/dist/net/IpInterface.js",
    "node_modules/effect/dist/net/IpNetwork.js",
    "node_modules/effect/dist/net/NetAddress.js",
  ]);
});

// An effect bump that pulls a new top-level folder into the bundle fails here visibly (ADR-0064 Network, MSN-0411).
test("probe verify bundle: the exact set of top-level effect folders", async () => {
  const r = await checkBundle("verify", { probe: true });
  const folders = new Set(
    r.effectInputs.map((i) => {
      const rest = i.slice("node_modules/effect/dist/".length).split("/");
      return rest.length > 1 ? rest[0] : "(root modules)";
    }),
  );
  assert.deepEqual([...folders].sort(), ["(root modules)", "cli", "crypto", "encoding", "http", "internal", "net", "persistence", "process", "reactivity", "sql"]);
});
