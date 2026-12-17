import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CLI_VERSION } from "../version.gen.js";
import { createGxtMcpServer } from "../mcp/mcp-tools-register.js";

export async function runMcpServe(): Promise<void> {
  const server = createGxtMcpServer(CLI_VERSION);
  const transport = new StdioServerTransport();
  await server.connect(transport);
}
