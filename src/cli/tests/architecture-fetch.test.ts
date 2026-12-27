import { runTest } from "#core/testing/run-test.js";
import { Effect } from "effect";
import { PlatformLive } from "#git/platform.js";
import type { Platform } from "#git/services.js";
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import path from "node:path";
import fs from "node:fs";
import os from "node:os";
import {
  buildAuthHeaders,
  fetchExternalArchitecture,
  type HttpFetcher,
} from "#missions/arch/external/architecture-fetch.js";
import { writeArchitectureCredential } from "#missions/arch/external/architecture-credential.js";
import { REL_ARCHITECTURE_POINTER_JSON } from "#core/constants.js";

const sync = async <A, E>(effect: Effect.Effect<A, E, Platform>): Promise<A> => runTest(effect, PlatformLive);

function writePointer(dest: string, body: Record<string, unknown>): void {
  fs.mkdirSync(path.join(dest, ".gitagent"), { recursive: true });
  fs.writeFileSync(path.join(dest, REL_ARCHITECTURE_POINTER_JSON), `${JSON.stringify(body, null, 2)}\n`, "utf8");
}

test("buildAuthHeaders: bearer and basic", () => {
  assert.deepEqual(buildAuthHeaders({
    schema_version: "0.1.0",
    slot: "architecture/wiki",
    kind: "bearer",
    stored_at: "t",
    values: { token: "sekrit" },
  }), { Authorization: "Bearer sekrit" });

  const basic = buildAuthHeaders({
    schema_version: "0.1.0",
    slot: "architecture/wiki",
    kind: "basic",
    stored_at: "t",
    values: { username: "u", password: "p" },
  });
  assert.equal(basic.Authorization, `Basic ${Buffer.from("u:p").toString("base64")}`);
});

test("fetchExternalArchitecture: rejects non-external kind", async () => {
  const dest = fs.mkdtempSync(path.join(os.tmpdir(), "og-arch-fetch-"));
  writePointer(dest, {
    schema_version: "0.1.0",
    kind: "file",
    location: "docs/ARCHITECTURE.md",
    read_hint: "read file",
  });
  const result = await runTest(fetchExternalArchitecture({ repoRoot: dest }), PlatformLive);
  assert.equal(result.status, "fallback");
  assert.match(result.message, /not external/);
});

test("fetchExternalArchitecture: fetches with bearer credential", async () => {
  const dest = fs.mkdtempSync(path.join(os.tmpdir(), "og-arch-fetch-"));
  writePointer(dest, {
    schema_version: "0.1.0",
    kind: "external",
    location: "https://wiki.example.com/arch",
    read_hint: "fetch wiki",
    access: { required: true, credential_slot: "architecture/wiki" },
  });
  await sync(writeArchitectureCredential(dest, "architecture/wiki", "bearer", { token: "tok" }));

  const fetcher: HttpFetcher = (url, init) =>
    Effect.sync(() => {
      assert.equal(url, "https://wiki.example.com/arch");
      const headers = init?.headers as Record<string, string>;
      assert.equal(headers.Authorization, "Bearer tok");
      return { status: 200, body: "# Architecture\n", contentType: "text/plain" };
    });

  const result = await runTest(fetchExternalArchitecture({ repoRoot: dest, fetcher }), PlatformLive);
  assert.equal(result.status, "fetched");
  assert.equal(result.body, "# Architecture\n");
});

test("fetchExternalArchitecture: fallback when credential missing", async () => {
  const dest = fs.mkdtempSync(path.join(os.tmpdir(), "og-arch-fetch-"));
  writePointer(dest, {
    schema_version: "0.1.0",
    kind: "external",
    location: "https://wiki.example.com/arch",
    read_hint: "fetch wiki",
    access: { required: true, credential_slot: "architecture/wiki" },
  });
  const result = await runTest(fetchExternalArchitecture({ repoRoot: dest }), PlatformLive);
  assert.equal(result.status, "fallback");
  assert.match(result.message, /credential slot/);
  assert.ok(result.discovery_skill.includes("ARCHITECTURE-DISCOVERY"));
});

test("fetchExternalArchitecture: a large answer is dropped at the limit, not read to its end, and the wait has an end (MSN-0528)", async (t) => {
  let sent = 0;
  const server = http.createServer((req, res) => {
    if (req.url === "/silent") return void res.writeHead(200).write("x");
    const block = Buffer.alloc(256 * 1024, "a");
    const more = (): void => {
      while (sent < 64 * 1024 * 1024 && !res.destroyed) {
        sent += block.length;
        if (!res.write(block)) return void res.once("drain", more);
      }
      res.end();
    };
    more();
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const read = async (page: string) => {
    const dest = fs.mkdtempSync(path.join(os.tmpdir(), "og-arch-fetch-"));
    writePointer(dest, { schema_version: "0.1.0", kind: "external", location: `http://127.0.0.1:${String((server.address() as { port: number }).port)}${page}`, read_hint: "x" });
    return sync(fetchExternalArchitecture({ repoRoot: dest }));
  };
  try {
    const large = await read("/large");
    assert.equal(large.status, "fallback");
    assert.match(large.message, /response exceeds 2097152 byte limit/);
    assert.ok(sent < 32 * 1024 * 1024, `the server could send ${String(sent)} bytes of 64 MB`);
    // The real wait is 30 seconds; here it ends sooner.
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    const waits: number[] = [];
    t.mock.method(AbortSignal, "timeout", (ms: number) => (waits.push(ms), timeout(200)));
    const silent = await read("/silent");
    assert.equal(silent.status, "fallback", "an answer that stops in the middle is no document");
    assert.deepEqual(waits, [30_000]);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});
