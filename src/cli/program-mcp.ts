import type { Command } from "commander";

/** `gantry mcp serve` runs on effect/cli (MSN-0479); this entry keeps commander's help until S5.7. */
export function registerMcpCommands(program: Command): void {
  program.command("mcp").description("Model Context Protocol bridge for GXT workflows").command("serve").description("Start stdio MCP server exposing gxt_* tools");
}
