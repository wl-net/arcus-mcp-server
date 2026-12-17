// Runs the real entry point as a child process against a fake bridge, over HTTP
// and over stdio.

import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { request as httpRequest, type IncomingHttpHeaders } from "node:http";
import { createServer, type AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { describe, it, before, afterEach } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { BridgeClient } from "../src/bridge-client.js";
import { MAX_BODY_BYTES, httpConfig, startHttp, type HttpListener } from "../src/http.js";
import { registerTools } from "../src/tools.js";
import { FakeBridgeServer, quietStderr, until, type BridgeRequest, type Reply } from "./helpers/ws-server.js";
import { FakeBridgeClient, startTools, text } from "./tools-harness.js";

const ENTRY = fileURLToPath(new URL("../src/index.js", import.meta.url));
const TOKEN = "test-token-0123456789";
const AUTH = { Authorization: `Bearer ${TOKEN}` };

// What a client may see with writes off. A new read-only tool belongs here once
// it's been checked that it changes nothing, here or at Arcus.
const READ_TOOLS = [
  "list_places", "list_history", "list_persons", "list_subsystems",
  "list_devices", "get_device", "get_devices",
  "list_rules", "list_rule_templates", "resolve_rule_template",
  "list_scenes", "list_incidents",
  "get_hub", "zwave_network_info", "zigbee_network_info", "zigbee_get_stats",
  "list_care_status",
];

async function freePort(): Promise<number> {
  const server = createServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  server.close();
  await once(server, "close");
  return port;
}

interface Response {
  status: number;
  headers: IncomingHttpHeaders;
  body: string;
}

/** A plain request, so tests can send any Host, method or body */
function send(
  port: number,
  method: string,
  path: string,
  headers: Record<string, string> = {},
  body?: string
): Promise<Response> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: "127.0.0.1", port, method, path, headers, agent: false }, (res) => {
      let data = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => (data += chunk));
      res.on("end", () => resolve({ status: res.statusCode!, headers: res.headers, body: data }));
    });
    req.on("error", reject);
    req.end(body);
  });
}

const JSON_HEADERS = { "Content-Type": "application/json", Accept: "application/json, text/event-stream" };
const LIST_TOOLS = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" });

describe("HTTP mode", () => {
  let bridge: FakeBridgeServer | undefined;
  let child: ChildProcess | undefined;
  let listener: HttpListener | undefined;
  let stderr = "";
  const clients: Client[] = [];

  before(quietStderr);
  afterEach(async () => {
    await Promise.all(clients.splice(0).map((c) => c.close()));
    if (child && child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
      await once(child, "exit");
    }
    listener?.close();
    await bridge?.stop();
    bridge = child = listener = undefined;
  });

  /** Start the entry point with only these settings, none of the caller's own */
  function run(env: Record<string, string>): ChildProcess {
    stderr = "";
    child = spawn(process.execPath, [ENTRY], { env, stdio: ["ignore", "ignore", "pipe"] });
    child.stderr!.setEncoding("utf8").on("data", (chunk) => (stderr += chunk));
    return child;
  }

  async function startServer(
    env: Record<string, string> = {},
    respond?: (req: BridgeRequest) => Reply | undefined | null
  ): Promise<{ port: number; bridge: FakeBridgeServer; child: ChildProcess }> {
    const fake = (bridge = new FakeBridgeServer(respond));
    const port = await freePort();
    const proc = run({
      ARCUS_BRIDGE_URL: await fake.start(),
      ARCUS_API_KEY: "api-key",
      ARCUS_MCP_TRANSPORT: "http",
      ARCUS_MCP_PORT: String(port),
      ARCUS_MCP_TOKEN: TOKEN,
      ...env,
    });
    await until(() => stderr.includes("running on HTTP") || proc.exitCode !== null, 10_000, "the server to listen");
    assert.equal(proc.exitCode, null, stderr);
    return { port, bridge: fake, child: proc };
  }

  async function connect(port: number): Promise<Client> {
    const client = new Client({ name: "test-client", version: "0.0.0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), {
      requestInit: { headers: AUTH },
    }));
    clients.push(client);
    return client;
  }

  const toolNames = async (client: Client) => (await client.listTools()).tools.map((t) => t.name).sort();

  const call = async (client: Client, name: string, args: Record<string, unknown> = {}) =>
    (await client.callTool({ name, arguments: args })) as CallToolResult;

  /** Run the entry point expecting it to refuse to start */
  async function refusesToStart(env: Record<string, string>, reason: RegExp): Promise<void> {
    const proc = run({ ARCUS_BRIDGE_URL: "http://127.0.0.1:9", ARCUS_API_KEY: "api-key", ...env });
    const [code] = await once(proc, "close");
    assert.equal(code, 1, stderr);
    assert.match(stderr, reason);
  }

  it("refuses to start without a token", async () => {
    await refusesToStart({ ARCUS_MCP_TRANSPORT: "http" }, /ARCUS_MCP_TOKEN is required/);
    await refusesToStart({ ARCUS_MCP_TRANSPORT: "http", ARCUS_MCP_TOKEN: " " }, /ARCUS_MCP_TOKEN is required/);
  });

  it("refuses to start with an unknown transport", async () => {
    await refusesToStart({ ARCUS_MCP_TRANSPORT: "sse", ARCUS_MCP_TOKEN: TOKEN }, /ARCUS_MCP_TRANSPORT must be stdio or http/);
  });

  it("answers 401 without the right token, before the method or the body", async () => {
    const { port, bridge } = await startServer();
    for (const headers of [
      {},
      { Authorization: "Bearer wrong" },
      { Authorization: `Bearer ${TOKEN}x` },
      { Authorization: `Basic ${TOKEN}` },
      { Authorization: TOKEN },
    ] as Record<string, string>[]) {
      for (const method of ["POST", "GET", "DELETE"]) {
        const res = await send(port, method, "/mcp", { ...JSON_HEADERS, ...headers }, method === "POST" ? LIST_TOOLS : undefined);
        assert.equal(res.status, 401, `${method} ${JSON.stringify(headers)}`);
        assert.equal(res.headers["www-authenticate"], "Bearer");
      }
    }
    assert.equal(bridge.handshakes.length, 0);
  });

  it("answers 421 for a Host that isn't allowed, even with the token", async () => {
    const { port } = await startServer();
    for (const host of ["evil.example", `evil.example:${port}`, "127.0.0.1", `127.0.0.1:${port + 1}`]) {
      const res = await send(port, "POST", "/mcp", { ...JSON_HEADERS, ...AUTH, Host: host }, LIST_TOOLS);
      assert.equal(res.status, 421, JSON.stringify(host));
    }
    const res = await send(port, "POST", "/mcp", { ...JSON_HEADERS, ...AUTH, Host: `LOCALHOST:${port}` }, LIST_TOOLS);
    assert.equal(res.status, 200, res.body);
  });

  it("answers only the Hosts in ARCUS_MCP_ALLOWED_HOSTS when it's set", async () => {
    const { port } = await startServer({ ARCUS_MCP_HOST: "0.0.0.0", ARCUS_MCP_ALLOWED_HOSTS: "10.0.0.5:3013, arcus.test" });
    for (const [host, status] of [["10.0.0.5:3013", 200], ["arcus.test", 200], ["10.0.0.5", 421], [`127.0.0.1:${port}`, 421]] as const) {
      const res = await send(port, "POST", "/mcp", { ...JSON_HEADERS, ...AUTH, Host: host }, LIST_TOOLS);
      assert.equal(res.status, status, host);
    }
  });

  it("answers 405 to anything but POST on /mcp, and 404 elsewhere", async () => {
    const { port } = await startServer();
    for (const method of ["GET", "DELETE", "PUT"]) {
      const res = await send(port, method, "/mcp", { ...AUTH, Accept: "text/event-stream" });
      assert.equal(res.status, 405, method);
      assert.equal(res.headers.allow, "POST");
    }
    assert.equal((await send(port, "POST", "/", { ...JSON_HEADERS, ...AUTH }, LIST_TOOLS)).status, 404);
  });

  it("answers /healthz without a token, whatever the Host, and without connecting to Arcus", async () => {
    const { port, bridge } = await startServer();
    const res = await send(port, "GET", "/healthz", { Host: "anything.example" });
    assert.equal(res.status, 200);
    assert.equal(res.body, "ok\n");
    assert.equal((await send(port, "POST", "/healthz")).status, 405);
    assert.equal(bridge.handshakes.length, 0);
  });

  it("initializes, lists only read-only tools and calls one", async () => {
    const { port, bridge } = await startServer({}, (req) =>
      req.messageType === "scene:ListScenes"
        ? { messageType: "scene:ListScenesResponse", attributes: { scenes: [{ "scene:name": "Movie night" }] } }
        : undefined
    );
    const client = await connect(port);
    assert.equal(client.getServerVersion()?.name, "arcus-mcp-server");
    assert.equal(bridge.handshakes.length, 0);

    const { tools } = await client.listTools();
    assert.deepEqual(tools.map((t) => t.name).sort(), [...READ_TOOLS].sort());
    for (const tool of tools) assert.equal(tool.annotations?.readOnlyHint, true, tool.name);

    const result = await call(client, "list_scenes");
    assert.equal(result.isError, undefined, text(result));
    assert.match(text(result), /Movie night/);
    assert.deepEqual(bridge.requestsOf("scene:ListScenes")[0].attributes, { placeId: "place-1" });
  });

  it("doesn't know write tools by name with writes off", async () => {
    const { port, bridge } = await startServer({ ARCUS_ENABLE_WRITE: "0" });
    const client = await connect(port);
    for (const [name, args] of [
      ["doorlock_buzz_in", { deviceAddress: "DRIV:dev:1" }],
      ["send_message", { destination: "SERV:sess:", messageType: "sess:Ping" }],
      ["set_active_place", { placeId: "place-2" }],
      ["list_events", {}],
    ] as const) {
      const result = await call(client, name, args);
      assert.equal(result.isError, true, name);
      assert.match(text(result), new RegExp(`Tool ${name} not found`));
    }
    assert.equal(bridge.requests.length, 0);
  });

  it("keeps the shared place and events out of reach with writes on", async () => {
    const { port, bridge } = await startServer({ ARCUS_ENABLE_WRITE: "1" });
    const client = await connect(port);
    const names = await toolNames(client);
    assert.equal(names.length, 36);
    assert.ok(names.includes("doorlock_buzz_in"));
    assert.ok(!names.includes("set_active_place"));
    assert.ok(!names.includes("list_events"));

    const attributes = { placeId: "place-2" };
    for (const result of [
      await call(client, "send_message", { destination: "SERV:sess:", messageType: "sess:SetActivePlace", attributes }),
      await call(client, "device_command", { deviceAddress: "SERV:sess:", commandName: "sess:SetActivePlace", attributes }),
    ]) {
      assert.equal(result.isError, true);
      assert.match(text(result), /would change the active place for every client/);
    }
    assert.equal(bridge.requestsOf("sess:SetActivePlace").length, 0);

    const result = await call(client, "disarm_alarm");
    assert.equal(result.isError, undefined, text(result));
    assert.equal(bridge.requestsOf("subalarm:Disarm").length, 1);
  });

  it("shares one bridge connection between concurrent clients", async () => {
    const { port, bridge } = await startServer({}, (req) =>
      req.messageType === "dev:GetAttributes" || req.messageType === "base:GetAttributes"
        ? { messageType: "base:GetAttributesResponse", attributes: { "base:address": req.destination } }
        : undefined
    );
    const [a, b] = await Promise.all([connect(port), connect(port)]);
    // Both clients number their requests alike, so a mix-up would cross the answers
    const calls = [];
    for (let i = 0; i < 5; i++) {
      for (const [client, who] of [[a, "a"], [b, "b"]] as const) {
        const deviceAddress = `DRIV:dev:${who}${i}`;
        calls.push(call(client, "get_device", { deviceAddress }).then((r) => assert.equal(JSON.parse(text(r))["base:address"], deviceAddress)));
      }
    }
    await Promise.all(calls);
    assert.equal(bridge.handshakes.length, 1);
  });

  it("refuses an oversized body", async () => {
    const { port, bridge } = await startServer();
    const body = JSON.stringify({
      jsonrpc: "2.0", id: 1, method: "tools/call",
      params: { name: "get_device", arguments: { deviceAddress: "x".repeat(MAX_BODY_BYTES) } },
    });
    const declared = { ...JSON_HEADERS, ...AUTH, "Content-Length": String(Buffer.byteLength(body)) };
    assert.equal((await send(port, "POST", "/mcp", declared, body)).status, 413);
    // Without a Content-Length the limit applies as the body arrives
    const chunked = { ...JSON_HEADERS, ...AUTH, "Transfer-Encoding": "chunked" };
    assert.equal((await send(port, "POST", "/mcp", chunked, body)).status, 413);
    assert.equal(bridge.requests.length, 0);
    // And it still answers
    assert.equal((await send(port, "POST", "/mcp", { ...JSON_HEADERS, ...AUTH }, LIST_TOOLS)).status, 200);
  });

  it("logs neither the token, the API key nor tool results", async () => {
    const { port } = await startServer({}, () => ({ messageType: "x:Response", attributes: { scenes: [{ "scene:name": "Movie night" }] } }));
    await call(await connect(port), "list_scenes");
    await send(port, "POST", "/mcp", { ...JSON_HEADERS, Authorization: "Bearer guessed-token" }, LIST_TOOLS);
    await until(() => stderr.includes("HTTP 401"), 3000, "the refusal to be logged");
    for (const secret of [TOKEN, "api-key", "guessed-token", "Movie night"]) {
      assert.ok(!stderr.includes(secret), `${secret} in: ${stderr}`);
    }
  });

  it("ends promptly on SIGTERM, with a call and an idle connection open", async () => {
    const { port, bridge, child } = await startServer({}, () => null);
    const client = await connect(port);
    const pending = call(client, "list_scenes").catch((err) => err);
    await until(() => bridge.requestsOf("scene:ListScenes").length === 1, 3000, "the call to reach the bridge");

    const started = Date.now();
    child.kill("SIGTERM");
    const [code, signal] = await once(child, "exit");
    assert.equal(code, 0, `signal ${signal}: ${stderr}`);
    assert.ok(Date.now() - started < 2000);
    await assert.rejects(send(port, "GET", "/healthz"), /ECONNREFUSED/);
    await client.close();
    await pending;
  });

  it("closes each request's server with its response, finished or abandoned", async () => {
    const port = await freePort();
    const fake = new FakeBridgeClient((req) => (req.messageType === "scene:ListScenes" ? new Promise<never>(() => {}) : undefined));
    let created = 0;
    let closed = 0;
    listener = await startHttp(httpConfig({ ARCUS_MCP_TOKEN: TOKEN, ARCUS_MCP_PORT: String(port) }), () => {
      const server = new McpServer({ name: "test", version: "0.0.0" });
      registerTools(server, fake as unknown as BridgeClient, async () => {}, { shared: true });
      created++;
      server.server.onclose = () => closed++;
      return server;
    });
    assert.equal((await send(port, "POST", "/mcp", { ...JSON_HEADERS, ...AUTH }, LIST_TOOLS)).status, 200);
    await until(() => closed === 1, 3000, "the finished request to close");

    const abort = new AbortController();
    const hanging = fetch(`http://127.0.0.1:${port}/mcp`, {
      method: "POST", headers: { ...JSON_HEADERS, ...AUTH }, signal: abort.signal,
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "list_scenes", arguments: {} } }),
    }).then((r) => r.text()).catch(() => "aborted");
    await until(() => fake.sent("scene:ListScenes").length === 1, 3000, "the call to start");
    abort.abort();
    assert.equal(await hanging, "aborted");
    await until(() => closed === 2, 3000, "the abandoned request to close");
    assert.equal(created, 2);
  });
});

describe("httpConfig", () => {
  const base = { ARCUS_MCP_TOKEN: TOKEN };

  it("listens on loopback, for loopback names, unless told otherwise", () => {
    assert.deepEqual(httpConfig(base), {
      host: "127.0.0.1", port: 8000, token: TOKEN,
      allowedHosts: ["127.0.0.1:8000", "localhost:8000", "[::1]:8000"],
    });
  });

  it("needs ARCUS_MCP_ALLOWED_HOSTS on any other address", () => {
    assert.throws(() => httpConfig({ ...base, ARCUS_MCP_HOST: "0.0.0.0" }), /ARCUS_MCP_ALLOWED_HOSTS is required/);
    assert.throws(() => httpConfig({ ...base, ARCUS_MCP_HOST: "0.0.0.0", ARCUS_MCP_ALLOWED_HOSTS: " , " }), /ARCUS_MCP_ALLOWED_HOSTS is required/);
    assert.deepEqual(
      httpConfig({ ...base, ARCUS_MCP_HOST: "0.0.0.0", ARCUS_MCP_ALLOWED_HOSTS: "10.0.0.5:3013, Arcus.Test" }).allowedHosts,
      ["10.0.0.5:3013", "arcus.test"]
    );
  });

  it("rejects bad ports, hosts and tokens without repeating the token", () => {
    for (const port of ["0", "65536", "-1", "80a", "8000.5", "0x50"]) {
      assert.throws(() => httpConfig({ ...base, ARCUS_MCP_PORT: port }), /ARCUS_MCP_PORT must be/, port);
    }
    for (const host of ["http://10.0.0.5:3013", "*", "a b"]) {
      assert.throws(() => httpConfig({ ...base, ARCUS_MCP_ALLOWED_HOSTS: host }), /not URLs or wildcards/, host);
    }
    assert.throws(() => httpConfig({ ARCUS_MCP_TOKEN: "two words" }), (err: Error) => !err.message.includes("two words"));
  });
});

describe("stdio mode", () => {
  before(quietStderr);

  it("still lists every tool, with the transport unset or stdio", async () => {
    const h = await startTools(new FakeBridgeClient());
    // Through JSON, as over stdio, which drops undefined values
    const expected = JSON.parse(JSON.stringify((await h.mcp.listTools()).tools));
    await h.close();
    assert.equal(expected.length, 38);

    for (const transport of [undefined, "stdio"]) {
      const client = new Client({ name: "test-client", version: "0.0.0" });
      await client.connect(new StdioClientTransport({
        command: process.execPath,
        args: [ENTRY],
        env: {
          ARCUS_BRIDGE_URL: "http://127.0.0.1:9",
          ARCUS_API_KEY: "api-key",
          ...(transport ? { ARCUS_MCP_TRANSPORT: transport } : {}),
        },
        stderr: "ignore",
      }));
      try {
        assert.deepEqual((await client.listTools()).tools, expected);
        const refused = (await client.callTool({ name: "disarm_alarm", arguments: {} })) as CallToolResult;
        assert.match(text(refused), /Write operations are disabled/);
      } finally {
        await client.close();
      }
    }
  });
});
