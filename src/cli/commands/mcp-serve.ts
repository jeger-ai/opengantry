import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { Effect } from "effect";
import { CLI_VERSION } from "../version.gen.js";
import { gxtMcpServer } from "../mcp/mcp-tools-register.js";
import { type CommandEffect, runCommandEffect } from "../output/command-boundary.js";

/** stdin has ended or closed: an MCP client disconnects so (the SDK's transport does not watch for it). */
const stdinEnded = Effect.callback<void>((resume) => {
  const done = (): void => resume(Effect.void);
  process.stdin.once("end", done).once("close", done);
  return Effect.sync(() => void process.stdin.off("end", done).off("close", done));
});

/** `gantry mcp serve`: serve until the client disconnects or a signal comes; either stops the commands its tools run. */
export const runMcpServe = (): CommandEffect =>
  runCommandEffect(
    {},
    Effect.scoped(
      Effect.gen(function* () {
        const { server, disconnected } = yield* gxtMcpServer(CLI_VERSION);
        yield* Effect.promise(() => server.connect(new StdioServerTransport()));
        yield* stdinEnded;
        yield* disconnected;
      }),
    ),
  );
