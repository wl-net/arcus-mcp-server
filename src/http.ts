// MCP over streamable HTTP (ARCUS_MCP_TRANSPORT=http), for clients on a private
// network: it has a bearer token but no TLS

import { createHash, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";

export interface HttpConfig {
  host: string;
  port: number;
  /** Bearer token every request to /mcp must carry */
  token: string;
  /** Whole Host headers /mcp answers, in lower case, port included */
  allowedHosts: string[];
}

export interface HttpListener {
  /** Stop listening and drop every connection */
  close(): void;
}

const DEFAULT_HOST = "127.0.0.1";
const DEFAULT_PORT = 8000;
const LOOPBACK_HOSTS = ["127.0.0.1", "localhost", "::1"];
/** Far more than any tool's arguments need */
export const MAX_BODY_BYTES = 256 * 1024;

function log(msg: string): void {
  process.stderr.write(`[arcus] ${msg}\n`);
}

/** Read the ARCUS_MCP_* settings, throwing if HTTP can't be served safely with them */
export function httpConfig(env: NodeJS.ProcessEnv): HttpConfig {
  const token = env.ARCUS_MCP_TOKEN?.trim();
  if (!token) throw new Error("ARCUS_MCP_TOKEN is required when ARCUS_MCP_TRANSPORT=http");
  if (!/^[\x21-\x7e]+$/.test(token)) throw new Error("ARCUS_MCP_TOKEN must be plain ASCII without spaces");

  const host = env.ARCUS_MCP_HOST?.trim() || DEFAULT_HOST;

  const portText = env.ARCUS_MCP_PORT?.trim() || String(DEFAULT_PORT);
  const port = Number(portText);
  if (!/^\d+$/.test(portText) || port < 1 || port > 65535) {
    throw new Error("ARCUS_MCP_PORT must be a port number from 1 to 65535");
  }

  let allowedHosts = (env.ARCUS_MCP_ALLOWED_HOSTS ?? "")
    .split(",")
    .map((h) => h.trim().toLowerCase())
    .filter((h) => h !== "");
  if (allowedHosts.some((h) => /[\s/*]/.test(h))) {
    throw new Error("ARCUS_MCP_ALLOWED_HOSTS takes whole Host headers such as 10.0.0.5:8000, not URLs or wildcards");
  }
  if (allowedHosts.length === 0) {
    // Which names reach a loopback address is known; for any other, only the user knows
    if (!LOOPBACK_HOSTS.includes(host)) {
      throw new Error("ARCUS_MCP_ALLOWED_HOSTS is required when ARCUS_MCP_HOST isn't a loopback address");
    }
    allowedHosts = [`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`];
  }

  return { host, port, token, allowedHosts };
}

/** Compare the request's bearer token in constant time; hashing makes the lengths equal */
function hasToken(req: IncomingMessage, expected: Buffer): boolean {
  const given = /^Bearer +(\S+)$/i.exec(req.headers.authorization ?? "")?.[1];
  return given !== undefined && timingSafeEqual(sha256(given), expected);
}

function sha256(value: string): Buffer {
  return createHash("sha256").update(value).digest();
}

/** Answer without reading the request's body, so close the connection after it */
function refuse(res: ServerResponse, status: number, message: string, headers: Record<string, string> = {}): void {
  res.writeHead(status, { "Content-Type": "application/json", Connection: "close", ...headers });
  res.end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32000, message }, id: null }));
}

/**
 * Serve MCP at POST /mcp and a health check at GET /healthz. It's stateless: every
 * request gets its own server from createMcpServer, closed with the response, so
 * there's no session to lose in a restart.
 */
export async function startHttp(config: HttpConfig, createMcpServer: () => McpServer): Promise<HttpListener> {
  const expectedToken = sha256(config.token);

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const path = (req.url ?? "").split("?")[0];

    if (path === "/healthz") {
      if (req.method !== "GET" && req.method !== "HEAD") return refuse(res, 405, "Method not allowed", { Allow: "GET, HEAD" });
      res.writeHead(200, { "Content-Type": "text/plain" });
      res.end("ok\n");
      return;
    }
    if (path !== "/mcp") return refuse(res, 404, "Not found");

    // The SDK transport's own allowedHosts is deprecated, answers 403, and would
    // run only after the token check, so the Host is checked here
    const host = req.headers.host ?? "";
    if (!config.allowedHosts.includes(host.toLowerCase())) {
      log(`HTTP 421 to ${req.socket.remoteAddress}: Host ${JSON.stringify(host.slice(0, 100))} isn't in ARCUS_MCP_ALLOWED_HOSTS`);
      return refuse(res, 421, "Misdirected request");
    }
    if (!hasToken(req, expectedToken)) {
      log(`HTTP 401 to ${req.socket.remoteAddress}: no bearer token, or the wrong one`);
      return refuse(res, 401, "Unauthorized", { "WWW-Authenticate": "Bearer" });
    }
    // Without sessions there's no stream to GET and nothing to DELETE
    if (req.method !== "POST") return refuse(res, 405, "Method not allowed", { Allow: "POST" });

    const server = createMcpServer();
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      maxRequestBodySize: MAX_BODY_BYTES,
    });
    res.on("close", () => {
      // Closes the transport too
      server.close().catch((err) => log(`Closing an MCP request failed: ${err}`));
    });
    await server.connect(transport);
    await transport.handleRequest(req, res);
  }

  const http = createServer((req, res) => {
    handle(req, res).catch((err) => {
      log(`HTTP request failed: ${err}`);
      if (res.headersSent) res.destroy();
      else refuse(res, 500, "Internal error");
    });
  });

  await new Promise<void>((resolve, reject) => {
    http.once("error", reject);
    http.listen(config.port, config.host, () => {
      http.off("error", reject);
      resolve();
    });
  });
  const { address, port } = http.address() as AddressInfo;
  log(`MCP server running on HTTP at ${address} port ${port}`);

  return {
    close() {
      http.close();
      http.closeAllConnections();
    },
  };
}
