import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { BridgeClient } from "./bridge-client.js";
import { createEnsureConnected } from "./connection.js";
import { httpConfig, startHttp, type HttpListener } from "./http.js";
import { registerTools } from "./tools.js";
import { Features, parseFeatures } from "./features.js";

function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) {
    process.stderr.write(`Error: ${name} environment variable is required\n`);
    process.exit(1);
  }
  return value;
}

const TRANSPORT = process.env.ARCUS_MCP_TRANSPORT?.trim() || "stdio";
if (TRANSPORT !== "stdio" && TRANSPORT !== "http") {
  process.stderr.write("Error: ARCUS_MCP_TRANSPORT must be stdio or http\n");
  process.exit(1);
}

const BRIDGE_URL = requireEnv("ARCUS_BRIDGE_URL");
const API_KEY = process.env.ARCUS_API_KEY;
const AUTH_TOKEN = API_KEY ? undefined : process.env.ARCUS_AUTH_TOKEN;
const USERNAME = API_KEY || AUTH_TOKEN ? undefined : requireEnv("ARCUS_USERNAME");
const PASSWORD = API_KEY || AUTH_TOKEN ? undefined : requireEnv("ARCUS_PASSWORD");
const PLACE_ID = process.env.ARCUS_PLACE_ID?.trim() || undefined;

const FEATURES = parseFeatures(process.env.FEATURES);

const bridgeClient = new BridgeClient({ personalInfo: FEATURES.has(Features.PERSONAL_INFO) });

/** Connect to the bridge lazily (on first tool call), or wait out an automatic reconnect. */
export const ensureConnected = createEnsureConnected(bridgeClient, {
  bridgeUrl: BRIDGE_URL,
  apiKey: API_KEY,
  authToken: AUTH_TOKEN,
  username: USERNAME,
  password: PASSWORD,
  placeId: PLACE_ID,
});

function createMcpServer(options: { shared: boolean }): McpServer {
  const mcpServer = new McpServer({
    name: "arcus-mcp-server",
    version: "1.0.0",
  });
  registerTools(mcpServer, bridgeClient, ensureConnected, options);
  return mcpServer;
}

let httpListener: HttpListener | undefined;

async function main(): Promise<void> {
  // Start MCP transport immediately — bridge connects on first tool call
  if (TRANSPORT === "http") {
    httpListener = await startHttp(httpConfig(process.env), () => createMcpServer({ shared: true }));
    return;
  }
  const transport = new StdioServerTransport();
  await createMcpServer({ shared: false }).connect(transport);
  process.stderr.write("[arcus] MCP server running on stdio\n");
}

// Graceful shutdown
function shutdown(): void {
  process.stderr.write("[arcus] Shutting down...\n");
  httpListener?.close();
  bridgeClient.disconnect();
  process.exit(0);
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

main().catch((err) => {
  process.stderr.write(`[arcus] Fatal: ${err}\n`);
  process.exit(1);
});
