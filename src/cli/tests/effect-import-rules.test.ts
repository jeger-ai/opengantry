import { runTest } from "#core/testing/run-test.js";
import { PlatformLive } from "#git/platform.js";
import type { Effect } from "effect";
import type { Platform } from "#git/services.js";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { archLaw, layerForFile } from "#core/law.js";
import { getRepoRoot } from "./test-git.js";
import { checkArchBoundariesForFiles, loadTargetArchitecture } from "#missions/arch/target-architecture.js";

const sync = async <A, E>(effect: Effect.Effect<A, E, Platform>): Promise<A> => runTest(effect, PlatformLive);

// ADR-0064: the Effect import rules of the real TARGET_ARCHITECTURE.yaml, judged by the production checker.
// The registry rules are left out: they read registry files that the fixture tree does not have.
const ROOT = getRepoRoot();
const dogfood = await sync(loadTargetArchitecture(ROOT));
const spec = { ...dogfood, rules: dogfood.rules.filter((r) => r.kind === "pattern" || r.kind === "owner") };

const NET = "RULE-NET-EFFECT";
const CORE = "RULE-CORE-EFFECT-PURE";
const OWNER = "OWNER-EFFECT-PLATFORM";
const TESTING = "OWNER-EFFECT-TESTING";
const GLOBALS = "OWNER-NET-GLOBALS";
const MISSIONS_FILE = "packages/missions/src/fixture.ts";
const CORE_FILE = "packages/core/src/fixture.ts";
const PLATFORM_FILE = "packages/git/src/platform.ts";

/** Rule ids that fire on one file with this body, sorted. */
async function ruleIds(file: string, body: string, law: Parameters<typeof checkArchBoundariesForFiles>[0] = spec): Promise<string[]> {
  const dest = fs.mkdtempSync(path.join(os.tmpdir(), "og-effect-rules-"));
  try {
    const abs = path.join(dest, file);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, body, "utf8");
    return (await sync(checkArchBoundariesForFiles(law, dest, [abs]))).violations.map((v) => v.rule_id).sort();
  } finally {
    fs.rmSync(dest, { recursive: true, force: true });
  }
}

// The backtick forms are concatenated so this file's own source holds no non-literal import for the contract scan.
const BT = "`";
const FORMS: Record<string, (spec: string) => string> = {
  named: (s) => `import { x } from "${s}";\nexport const y = x;\n`,
  namespace: (s) => `import * as E from "${s}";\nexport const y = E;\n`,
  "side-effect": (s) => `import "${s}";\n`,
  dynamic: (s) => `export const load = () => import("${s}");\n`,
  require: (s) => `const m = require("${s}");\nexport const y = m;\n`,
  "re-export, single quotes": (s) => `export * from '${s}';\n`,
  "type-only": (s) => `import type { X } from "${s}";\n`,
  "dynamic, backtick": (s) => "export const load = () => import(" + BT + s + BT + ");\n",
  "require, backtick": (s) => "const m = require(" + BT + s + BT + ");\nexport const y = m;\n",
};

const PLATFORM_ALLOWED = ["NodeFileSystem", "NodePath", "NodeChildProcessSpawner", "NodeRuntime", "NodeStdio", "NodeTerminal"];
// Every other module of @effect/platform-node-shared 4.1.5 (dist/*.js), the barrel included. NodeSocket can connect
// to any host (Net.createConnection, Tls.connect), so it is banned too (owner decision D1, 2026-11-26).
const PLATFORM_BANNED = ["NodeSocket", "NodeWS", "NodeSocketServer", "NodeDatagramSocket", "NodeAddressResolver", "NodeDns", "NodeClusterSocket", "NodeHttpCompression", "NodeCrypto", "NodeSink", "NodeStream", "index"];
// effect is judged by an allowlist (spec v5.3 G7): the root, one-segment root modules (effect/Schema), and
// effect/{schema,cli,process,encoding}. Every other subpath of effect 4.1.5 is banned, the ones reached through
// its "./*" export (effect/socket/Socket, effect/http/FetchHttpClient) included.
const EFFECT_NET = ["ai", "chat", "cluster", "devtools", "eventlog", "http", "http-api", "net", "persistence", "rpc", "sql", "workflow", "workers", "graphql", "observability", "socket", "jose", "reactivity", "crypto", "protobuf"];
const EFFECT_ALLOWED = ["effect", "effect/Schema", "effect/JsonSchema", "effect/Clock", "effect/schema", "effect/schema/Model", "effect/cli", "effect/cli/Command", "effect/process", "effect/process/ChildProcess", "effect/encoding", "effect/encoding/Base64"];

const BANNED: [string, string[]][] = [
  ["ws", [NET]],
  ["ws/wrapper.mjs", [NET]],
  ["undici", [NET]],
  ["@effect/platform-node", [NET]],
  ["@effect/platform-node/NodeHttpServer", [NET]],
  ["@effect/platform-node-shared", [NET, OWNER].sort()],
  ...PLATFORM_BANNED.map((m): [string, string[]] => [`@effect/platform-node-shared/${m}`, [NET, OWNER].sort()]),
  ...EFFECT_NET.flatMap((m): [string, string[]][] => [[`effect/${m}`, [NET]], [`effect/${m}/Module`, [NET]]]),
  ["effect/socket/Socket", [NET]],
  ["effect/http/FetchHttpClient", [NET]],
  ["effect/index", [NET]],
  ["effect/Schema/Inner", [NET]],
  ["effect/", [NET]],
];

for (const [specifier, expected] of BANNED) {
  test(`effect import rules: ${specifier} fails in every import form`, async () => {
    for (const [form, body] of Object.entries(FORMS)) {
      assert.deepEqual(await ruleIds(MISSIONS_FILE, body(specifier)), expected, `${form} import of ${specifier}`);
    }
  });
}

test("effect import rules: the network-capable platform modules and the barrel stay banned in platform.ts", async () => {
  for (const m of ["NodeSocket", "NodeWS", "NodeSocketServer", "NodeDatagramSocket"]) {
    for (const [form, body] of Object.entries(FORMS)) {
      assert.deepEqual(await ruleIds(PLATFORM_FILE, body(`@effect/platform-node-shared/${m}`)), [NET], `${form} import of ${m}`);
    }
  }
  assert.deepEqual(await ruleIds(PLATFORM_FILE, FORMS.namespace!("@effect/platform-node-shared")), [NET]);
});

test("effect import rules: an allowed platform subpath passes in platform.ts only", async () => {
  for (const m of PLATFORM_ALLOWED) {
    for (const [form, body] of Object.entries(FORMS)) {
      assert.deepEqual(await ruleIds(PLATFORM_FILE, body(`@effect/platform-node-shared/${m}`)), [], `${form} import of ${m} in platform.ts`);
      assert.deepEqual(await ruleIds(MISSIONS_FILE, body(`@effect/platform-node-shared/${m}`)), [OWNER], `${form} import of ${m} outside platform.ts`);
    }
    assert.deepEqual(await ruleIds("src/cli/commands/fixture.ts", FORMS.dynamic!(`@effect/platform-node-shared/${m}`)), [OWNER], `${m} from the CLI`);
  }
});

test("effect import rules: core may not import Effect's I/O modules", async () => {
  for (const s of ["effect/process", "effect/process/ChildProcess", "effect/cli", "effect/FileSystem", "effect/Path"]) {
    assert.deepEqual(await ruleIds(CORE_FILE, FORMS.namespace!(s)), [CORE], s);
    assert.deepEqual(await ruleIds(CORE_FILE, FORMS["dynamic, backtick"]!(s)), [CORE], `${s} in backticks`);
  }
  for (const s of ["effect/socket", "effect/socket/Socket"]) {
    assert.deepEqual(await ruleIds(CORE_FILE, FORMS.namespace!(s)), [CORE, NET].sort(), `${s} fails both rules in core`);
  }
  for (const name of ["FileSystem", "Path", "ChildProcess", "ChildProcessSpawner"]) {
    assert.deepEqual(await ruleIds(CORE_FILE, `import { Effect, ${name} } from "effect";\nexport const y = Effect;\n`), [CORE], name);
  }
  assert.deepEqual(await ruleIds(CORE_FILE, `import type {\n  Layer,\n  FileSystem,\n} from "effect";\n`), [CORE], "multi-line type import");
  assert.deepEqual(await ruleIds(CORE_FILE, FORMS.named!("effect/http")), [NET], "a network module in core fails by the net rule");
});

test("effect import rules: core may import the pure effect modules", async () => {
  assert.deepEqual(await ruleIds(CORE_FILE, `import { Effect, Layer, Schema, PathLaw } from "effect";\nexport const y = Effect;\n`), []);
  assert.deepEqual(await ruleIds(CORE_FILE, FORMS.namespace!("effect/Schema")), []);
});

test("effect import rules: the allowed effect modules pass outside core", async () => {
  for (const s of [...EFFECT_ALLOWED, "effect/FileSystem"]) {
    for (const [form, body] of Object.entries(FORMS)) assert.deepEqual(await ruleIds(MISSIONS_FILE, body(s)), [], `${form} import of ${s}`);
  }
  assert.deepEqual(await ruleIds(MISSIONS_FILE, `import { FileSystem } from "effect";\nexport const y = FileSystem;\n`), []);
});

test("effect import rules: effect/testing is allowed only in packages/*/src/testing/", async () => {
  for (const s of ["effect/testing", "effect/testing/TestClock"]) {
    for (const [form, body] of Object.entries(FORMS)) {
      assert.deepEqual(await ruleIds(MISSIONS_FILE, body(s)), [TESTING], `${form} import of ${s} in production code`);
      assert.deepEqual(await ruleIds("packages/git/src/testing/fixture.ts", body(s)), [], `${form} import of ${s} in a testing folder`);
    }
  }
  assert.deepEqual(await ruleIds("packages/core/src/testing/sub/fixture.ts", FORMS.named!("effect/testing")), [], "a nested testing folder");
  for (const file of ["packages/git/src/testingX/fixture.ts", "src/cli/testing/fixture.ts"]) {
    assert.deepEqual(await ruleIds(file, FORMS.named!("effect/testing")), [TESTING], file);
  }
});

test("effect import rules: global fetch and WebSocket only in the named network files", async () => {
  for (const body of [
    "export const get = (u: string) => fetch(u);\n",
    "export const get = (u: string) => globalThis.fetch(u);\n",
    "export const get = (u: string) => fetch (u);\n",
    "export const open = (u: string) => new WebSocket(u);\n",
    "export const get = (u: string) => global.fetch(u);\n",
    "export const get = (u: string) => globalThis?.fetch(u);\n",
    "export const get = (u: string) => fetch?.(u);\n",
    "export const get = (u: string) => globalThis[\"fetch\"](u);\n",
    "export const get = (u: string) => self.fetch(u);\n",
    "export const get = (u: string) => window.fetch(u);\n",
    "export const f = globalThis.fetch;\n",
  ]) {
    assert.deepEqual(await ruleIds(MISSIONS_FILE, body), [GLOBALS], body);
    assert.deepEqual(await ruleIds(CORE_FILE, body), [GLOBALS], `${body} in core`);
  }
  for (const body of [
    "import type { Remote } from \"./remote.js\";\nexport const run = (git: Remote) => git.fetch(\"origin\");\n",
    "export const p = (x: () => void) => policyFetch(x);\ndeclare function policyFetch(x: () => void): void;\n",
    "export const prefetch = (x: string) => x;\nprefetch(\"a\");\n",
  ]) {
    assert.deepEqual(await ruleIds(MISSIONS_FILE, body), [], body);
  }
  for (const body of ["// fetch, verify and inspect the remote\nexport const x = 1;\n"]) assert.deepEqual(await ruleIds(MISSIONS_FILE, body), [], body);
  // Known limit (ADR-0064): a method or function definition named fetch matches too, the safe direction.
  assert.deepEqual(await ruleIds(MISSIONS_FILE, "export interface Remote { fetch(r: string): void }\n"), [GLOBALS], "a method named fetch");
  for (const file of ["packages/missions/src/admission/github-client.ts", "packages/missions/src/arch/external/architecture-fetch.ts"]) {
    assert.deepEqual(await ruleIds(file, "export const get = (u: string) => fetch(u);\n"), [], file);
  }
});

test("effect import rules: names that only contain a banned one pass", async () => {
  for (const s of ["./rows.js", "news", "@types/ws", "undici-types", "./ws.js", "effect-like", "effect/HttpLike", "@scope/effect/socket"]) {
    for (const [form, body] of Object.entries(FORMS)) assert.deepEqual(await ruleIds(MISSIONS_FILE, body(s)), [], `${form} import of ${s}`);
  }
  assert.deepEqual(await ruleIds(MISSIONS_FILE, `// @types/ws comes with ws; we never load "ws".\nexport const pkg = "@types/ws";\n`), []);
});

test("effect import rules: the existing network paths still pass (ADR-0055, ADR-0064)", async () => {
  for (const file of [
    "packages/missions/src/npm-ci/fetch.ts",
    "packages/missions/src/admission/github-client.ts",
    "packages/missions/src/arch/external/architecture-fetch.ts",
    "packages/cage/src/sandbox-probe/probe.ts",
    "packages/verify/src/keyless.ts",
  ]) {
    assert.deepEqual(await ruleIds(file, fs.readFileSync(path.join(ROOT, file), "utf8")), [], file);
  }
});

const NODE_NET = "OWNER-NODE-NET";
const CHILD = "OWNER-CHILD-PROCESS";

test("node import rules: the network built-ins only in the named exception files (G7, MSN-0465)", async () => {
  for (const m of ["http", "https", "http2", "tls", "net", "dgram", "dns", "dns/promises", "_http_agent", "_tls_wrap"]) {
    for (const s of [`node:${m}`, m]) {
      for (const [form, body] of Object.entries(FORMS)) {
        assert.deepEqual(await ruleIds(MISSIONS_FILE, body(s)), [NODE_NET], `${form} import of ${s}`);
      }
    }
    assert.deepEqual(await ruleIds(CORE_FILE, `export const m = process.getBuiltinModule("node:${m}");\n`), [NODE_NET], `getBuiltinModule ${m}`);
  }
  for (const [file, m] of [
    ["packages/missions/src/npm-ci/fetch.ts", "node:https"],
    ["packages/cage/src/sandbox-probe/probe.ts", "node:dgram"],
    ["packages/git/src/broker-socket-live.ts", "node:net"],
  ] as const) {
    assert.deepEqual(await ruleIds(file, FORMS.named!(m)), [], file);
  }
  for (const s of ["node:path", "./net.js", "netmask", "node:crypto", "httpx"]) {
    assert.deepEqual(await ruleIds(MISSIONS_FILE, FORMS.named!(s)), [], s);
  }
});

test("node import rules: node:child_process only in the platform files and the named exceptions (S3.8)", async () => {
  for (const s of ["node:child_process", "child_process"]) {
    for (const [form, body] of Object.entries(FORMS)) {
      assert.deepEqual(await ruleIds(MISSIONS_FILE, body(s)), [CHILD], `${form} import of ${s}`);
      assert.deepEqual(await ruleIds("src/cli/commands/fixture.ts", body(s)), [CHILD], `${form} import of ${s} in the CLI`);
    }
  }
  assert.deepEqual(await ruleIds(MISSIONS_FILE, `export const cp = process.getBuiltinModule("child_process");\n`), [CHILD]);
  for (const file of ["packages/git/src/proc-service.ts", "packages/git/src/platform.ts", "packages/missions/src/admission/dispatch.ts"]) {
    assert.deepEqual(await ruleIds(file, FORMS.named!("node:child_process")), [], file);
  }
  // Ported off the list: cage-watch-run (MSN-0470), cage-scope (MSN-0471), the sandbox probe (MSN-0472), and the CLI's admission
  // command and approval prompt (MSN-0490).
  const ported = ["cage-watch-run.ts", "cage-scope.ts", "sandbox-probe/fixture.ts", "sandbox-probe/host.ts", "sandbox-probe/probe.ts"];
  for (const file of [...ported.map((f) => `packages/cage/src/${f}`), "src/cli/commands/admission.ts", "src/cli/flows/approve-prompt.ts"]) {
    assert.deepEqual(await ruleIds(file, FORMS.named!("node:child_process")), [CHILD], file);
  }
});

test("node import rules: node:fs only in the files ADR-0064 names (MSN-0551)", async () => {
  const FS = "OWNER-NODE-FS";
  for (const s of ["node:fs", "fs", "node:fs/promises", "fs/promises"]) {
    for (const [form, body] of Object.entries(FORMS)) {
      for (const file of [MISSIONS_FILE, "packages/cage/src/fixture.ts", "src/cli/commands/fixture.ts"]) assert.deepEqual(await ruleIds(file, body(s)), [FS], `${form} import of ${s} in ${file}`);
    }
  }
  assert.deepEqual(await ruleIds(MISSIONS_FILE, `export const f = process.getBuiltinModule("fs");\n`), [FS]);
  for (const s of ["./fs.js", "#git/fs-service.js", "fs-extra"]) assert.deepEqual(await ruleIds(MISSIONS_FILE, FORMS.named!(s)), [], s);
  // Every named file still needs its place: one that no longer uses node:fs leaves the list.
  const rule = dogfood.rules.find((r) => r.id === FS);
  const owners = rule?.kind === "owner" ? rule.owners : [];
  assert.equal(owners.length, 28);
  for (const file of owners) assert.match(fs.readFileSync(path.join(ROOT, file), "utf8"), /["'](?:node:)?fs(?:\/promises)?["']/, file);
});

test("node import rules: the current exception files pass on their own source", async () => {
  for (const file of [
    "packages/git/src/proc-service.ts",
    "packages/missions/src/admission/dispatch.ts",
    "packages/cage/src/sandbox-probe/canaries.ts",
    "packages/git/src/broker-socket-live.ts",
  ]) {
    assert.deepEqual(await ruleIds(file, fs.readFileSync(path.join(ROOT, file), "utf8")), [], file);
  }
});

test("core purity: no file, process, OS or terminal module, with or without node: (MSN-0499)", async () => {
  // The substring rules on scanned specifiers belong to it too; the budgets and registries have no files here.
  const law = { ...dogfood, rules: dogfood.rules.filter((r) => !["budget", "registry", "dependency", "duplicate", "cycles"].includes(r.kind ?? "")) };
  const ownerOf: Record<string, string> = { fs: "OWNER-NODE-FS", "fs/promises": "OWNER-NODE-FS", child_process: "OWNER-CHILD-PROCESS" };
  for (const mod of ["fs", "fs/promises", "os", "child_process", "worker_threads", "readline", "tty"]) {
    for (const spec of [mod, `node:${mod}`]) {
      const scanned: Record<string, string> = { fs: "RULE-CORE-NO-FS", "fs/promises": "RULE-CORE-NO-FS", os: "RULE-CORE-NO-OS", child_process: "RULE-CORE-NO-CHILD-PROCESS" };
      const rule = (spec.startsWith("node:") && scanned[mod]) || "RULE-CORE-NO-IO";
      const owner = ownerOf[mod];
      const expected = owner ? [owner, rule].sort() : [rule];
      assert.deepEqual(await ruleIds(CORE_FILE, FORMS["named"]!(spec), law), expected, spec);
    }
    if (!ownerOf[mod]) assert.deepEqual(await ruleIds(MISSIONS_FILE, FORMS["named"]!(mod)), [], `${mod} outside core`);
  }
  assert.deepEqual(await ruleIds(CORE_FILE, 'import fs from /* a comment */ "node:fs";\nexport const y = fs;\n', law), ["RULE-CORE-NO-FS"], "a comment inside the import hides nothing");
  for (const spec of ["node:crypto", "node:path", "node:zlib", "./fs.js", "#core/os.js"]) assert.deepEqual(await ruleIds(CORE_FILE, FORMS["named"]!(spec), law), [], spec);
});

test("layers: a new file or folder under src/cli is counted, and lib and command may not import delivery (MSN-0499)", () => {
  const layers = archLaw({ layers: dogfood.layers });
  for (const f of ["src/cli/stray.ts", "src/cli/newrole/a.ts"]) assert.equal(layerForFile(layers, f), "unassigned", f);
  assert.equal(layerForFile(layers, "src/cli/commands/pin.ts"), "command");
  assert.equal(layerForFile(layers, "src/cli/index.ts"), "delivery");
  assert.ok(dogfood.rules.some((r) => r.kind === "budget" && r.id === "BUDGET-UNASSIGNED"));
  for (const id of ["RULE-LIB-NO-DELIVERY-LAYER", "RULE-COMMAND-NO-DELIVERY-LAYER", "RULE-CORE-NO-MISSIONS-LAYER"]) assert.ok(dogfood.rules.some((r) => r.id === id), id);
});
