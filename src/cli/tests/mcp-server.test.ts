// MSN-0441 (#400 S2.8b): the GXT MCP server on the SDK's low-level Server, driven by the SDK's Client over the in-memory
// transport. tools/list is equivalent to the one the zod McpServer listed (A2.15): fixtures/mcp-corpus/ holds that list and
// the ajv verdict of each tool's input schema on a seed and its S2.4 mutants, frozen before the port.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { after, before } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Ajv } from "ajv";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { CallToolResult, Tool } from "@modelcontextprotocol/sdk/types.js";
import { Effect, Exit, Scope } from "effect";
import { PlatformLive } from "#git/platform.js";
import { gxtMcpServer } from "../mcp/mcp-tools-register.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const CORPUS = path.join(ROOT, "src/cli/tests/fixtures/mcp-corpus");
const read = <T>(name: string): T => JSON.parse(fs.readFileSync(path.join(CORPUS, name), "utf8")) as T;
const frozenTools = read<Tool[]>("tools-list.json");
const seeds = read<Record<string, unknown>>("arguments.json");
const verdicts = read<Record<string, Record<string, boolean>>>("verdicts.json");
// The S2.4 corpus generator is a core test module, built to dist/ outside this project's sources.
const { mutants } = (await import(pathToFileURL(path.join(ROOT, "dist/packages/core/tests/schema-corpus.js")).href)) as {
  mutants: (base: { id: string; schema: string; value: unknown; sha256: string }) => { id: string; value: unknown }[];
};

const client = new Client({ name: "mcp-server-test", version: "0" });
const scope = Scope.makeUnsafe();
before(async () => {
  const [server, ours] = InMemoryTransport.createLinkedPair();
  const gxt = await Effect.runPromise(Scope.provide(scope)(gxtMcpServer("0.0.0-test")).pipe(Effect.provide(PlatformLive)));
  await gxt.server.connect(server);
  await client.connect(ours);
});
after(async () => {
  await client.close();
  await Effect.runPromise(Scope.close(scope, Exit.void));
});

const call = (name: string, args: Record<string, unknown>) => client.callTool({ name, arguments: args }) as Promise<CallToolResult>;
const text = (r: CallToolResult) => (r.content[0] as { text: string }).text;

test("A2.16b: the server is the low-level Server with the tools capability", () => {
  assert.deepEqual(client.getServerCapabilities()?.tools, {});
  assert.equal(client.getServerVersion()?.name, "opengantry-gxt");
});

test("A2.15: tools/list keeps every tool's name, description, properties, property descriptions, required list and execution", async () => {
  const { tools } = await client.listTools();
  const shape = (t: Tool) => {
    const s = t.inputSchema as { properties?: Record<string, { description?: string }>; required?: string[] };
    const props = s.properties ?? {};
    return {
      name: t.name,
      description: t.description,
      properties: Object.fromEntries(Object.keys(props).sort().map((k) => [k, props[k]!.description ?? null])),
      required: [...(s.required ?? [])].sort(),
      execution: t.execution,
    };
  };
  assert.deepEqual(tools.map(shape), frozenTools.map(shape));
});

test("A2.15: each tool's input schema gives the frozen ajv verdict on its seed and every mutant", async () => {
  const { tools } = await client.listTools();
  const ajv = new Ajv({ strict: false, allErrors: true });
  const differ: string[] = [];
  for (const t of tools) {
    const validate = ajv.compile(t.inputSchema);
    const cases = [{ id: `${t.name}:seed`, value: seeds[t.name] }, ...mutants({ id: `${t.name}:seed`, schema: t.name, value: seeds[t.name], sha256: "" })];
    assert.deepEqual(cases.map((c) => c.id).sort(), Object.keys(verdicts[t.name]!).sort(), t.name);
    for (const c of cases) if (validate(c.value) !== verdicts[t.name]![c.id]) differ.push(`${c.id}: zod ${String(verdicts[t.name]![c.id])}`);
  }
  assert.deepEqual(differ, []);
});

test("A2.16: invalid arguments are an isError result and the handler is not invoked", async () => {
  const r = await call("gxt_check_signature", { mission_file_path: 5 });
  assert.equal(r.isError, true);
  assert.match(text(r), /^MCP error -32602: Input validation error: Invalid arguments for tool gxt_check_signature: \/mission_file_path: /);
});

test("A2.16: an unknown tool is an isError result", async () => {
  const r = await call("gxt_nope", {});
  assert.equal(r.isError, true);
  assert.equal(text(r), "MCP error -32602: Tool gxt_nope not found");
});

test("A2.16: a handler that throws is an isError result with its message", async () => {
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "og-mcp-outside-"));
  const cwd = process.cwd();
  try {
    process.chdir(outside);
    const r = await call("gxt_check_signature", { mission_file_path: "nope.yaml" });
    assert.equal(r.isError, true);
    assert.match(text(r), /not inside a git repository/);
  } finally {
    process.chdir(cwd);
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test("unknown argument keys are ignored, as zod's default object did", async () => {
  const r = await call("gxt_admission_request", { message: { type: "capabilities" }, extra: 1 });
  assert.notEqual(r.isError, true, text(r));
});

test("A2.14: the CLI's MCP code imports no zod", () => {
  const dir = path.join(ROOT, "src/cli/mcp");
  const offenders = fs.readdirSync(dir).filter((f) => /\bfrom\s+["']zod(?:\/[^"']*)?["']/.test(fs.readFileSync(path.join(dir, f), "utf8")));
  assert.deepEqual(offenders, []);
});
