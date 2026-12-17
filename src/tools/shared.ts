// Guards, error handling and registration helpers shared by every tool area

import type { z, ZodRawShape, ZodTypeAny } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult, ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import { describeErrorResponse, isErrorResponse, type BridgeClient, type BridgeMessage } from "../bridge-client.js";
import {
  Account, Base, Device, Hub, HubAdvanced, Person, PersonService, Place, Rule, Scene, SessionService,
} from "../capabilities.js";

// Destructive message types that the generic paths (device_command and
// send_message) refuse to send. rule:Delete has one sanctioned route, the
// delete_rule tool, which is annotated destructive so clients confirm it first.
export const BLOCKED_MESSAGE_TYPES = new Set([
  Account.CMD_DELETE,
  Hub.CMD_DELETE,
  "hub:Deregister",
  HubAdvanced.CMD_FACTORYRESET,
  Place.CMD_DELETE,
  "place:RemoveDevice",
  "place:RemovePerson",
  Person.CMD_DELETE,
  Person.CMD_REMOVEFROMPLACE,
  "person:SetPassword",
  PersonService.CMD_CHANGEPASSWORD,
  Device.CMD_REMOVE,
  Device.CMD_FORCEREMOVE,
  Scene.CMD_DELETE,
  Rule.CMD_DELETE,
  "base:Remove",
]);

// ── Guards and error handling ─────────────────────────────────────────

export const WRITE_BLOCKED_MSG = "Write operations are disabled. Set ARCUS_ENABLE_WRITE=1 to enable device commands, alarm control, and other actions.";

/**
 * Read an on/off setting. Only "1" or "true" (any case) turn it on, so
 * ARCUS_ENABLE_WRITE=0 or =false leaves writes off rather than enabling them.
 */
export function envFlag(name: string): boolean {
  const value = process.env[name]?.trim().toLowerCase();
  return value === "1" || value === "true";
}

export type ToolError = CallToolResult & { isError: true };

/** Shared state every tool handler needs */
export interface ToolContext {
  client: BridgeClient;
  ensureConnected: () => Promise<void>;
  /** Several clients share this one session with Arcus, as over HTTP (see offersTool) */
  shared?: boolean;
}

export function textResult(text: string): CallToolResult {
  return { content: [{ type: "text", text }] };
}

export function errorResult(text: string): ToolError {
  return { content: [{ type: "text", text }], isError: true };
}

export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export { describeErrorResponse, isErrorResponse };

/**
 * sendRequest resolves (rather than rejects) when Arcus replies with an Error
 * message. Throw instead, so the tool wrapper reports it with isError.
 */
export function checkResponse(resp: BridgeMessage, request: string): BridgeMessage {
  if (isErrorResponse(resp)) throw new Error(describeErrorResponse(resp, request));
  return resp;
}

/** Send a request and throw if Arcus replies with an Error */
export async function request(
  client: BridgeClient,
  destination: string,
  messageType: string,
  attributes: Record<string, unknown> = {}
): Promise<BridgeMessage> {
  return checkResponse(await client.sendRequest(destination, messageType, attributes), messageType);
}

/**
 * Wrap a tool handler so anything it throws (Error replies, timeouts,
 * "WebSocket is not connected", connect failures) becomes an isError result.
 */
export function withErrorHandling<A extends unknown[]>(
  handler: (...args: A) => Promise<CallToolResult>
): (...args: A) => Promise<CallToolResult> {
  return async (...args: A) => {
    try {
      return await handler(...args);
    } catch (err) {
      return errorResult(errorMessage(err));
    }
  };
}

/**
 * Common pre-flight checks. Order matters: the write gate first (no point
 * connecting for a call that will be refused), then connect, then the active
 * place, since API-key mode selects the place while connecting.
 */
export async function preflight(
  ctx: ToolContext,
  opts: { write?: boolean; place?: boolean } = {}
): Promise<ToolError | null> {
  if (opts.write && !envFlag("ARCUS_ENABLE_WRITE")) return errorResult(WRITE_BLOCKED_MSG);
  await ctx.ensureConnected();
  if (opts.place !== false && !ctx.client.activePlaceId) {
    const problem = ctx.client.placeProblem;
    const fix = ctx.shared ? "Set ARCUS_PLACE_ID on the server." : "Call set_active_place first.";
    return errorResult(`No active place set${problem ? ` (${problem})` : ""}. ${fix}`);
  }
  return null;
}

export function blockedMessage(messageType: string, ctx: ToolContext): ToolError | null {
  if (ctx.shared && messageType === SessionService.CMD_SETACTIVEPLACE) {
    return errorResult(`Blocked: "${messageType}" would change the active place for every client of this server.`);
  }
  if (!BLOCKED_MESSAGE_TYPES.has(messageType)) return null;
  const hint = messageType === Rule.CMD_DELETE ? " Use the delete_rule tool instead." : "";
  return errorResult(`Blocked: "${messageType}" is a destructive operation and is not allowed.${hint}`);
}

/** Run fn, turning anything it throws (synchronously or not) into { error } */
export async function attempt<T>(fn: () => Promise<T>): Promise<T | { error: string }> {
  try {
    return await fn();
  } catch (err) {
    return { error: errorMessage(err) };
  }
}

export async function getHubAddress(client: BridgeClient): Promise<{ address: string; id: string } | ToolError> {
  const hubResp = await request(client, client.placeDestination, Place.CMD_GETHUB);
  const hub = hubResp.payload.attributes.hub as Record<string, unknown> | undefined;
  if (!hub) {
    return errorResult("No hub found at active place.");
  }
  return { address: hub[Base.ATTR_ADDRESS] as string, id: hub[Base.ATTR_ID] as string };
}

// ── Tool annotations ──────────────────────────────────────────────────
// Hints for clients deciding what to auto-approve or confirm. Every tool acts
// on the user's own Arcus account, so openWorldHint is false unless noted.

export const READ_ONLY: ToolAnnotations = { readOnlyHint: true, openWorldHint: false };

/** Annotations for a tool that changes state */
export function writes(opts: { destructive: boolean; idempotent: boolean; openWorld?: boolean }): ToolAnnotations {
  return {
    readOnlyHint: false,
    destructiveHint: opts.destructive,
    idempotentHint: opts.idempotent,
    openWorldHint: opts.openWorld ?? false,
  };
}

export interface ToolConfig<Args extends ZodRawShape> {
  title: string;
  description: string;
  inputSchema: Args;
  annotations: ToolAnnotations;
}

/** Text for a command whose success reply is EmptyMessage */
export function emptyOk(resp: BridgeMessage, okText: string): CallToolResult {
  return textResult(resp.payload.messageType === "EmptyMessage" ? okText : JSON.stringify(resp.payload));
}

// Tools that change what the other clients of a shared session see: the active
// place, and the event buffer, which list_events empties
const SINGLE_CLIENT_TOOLS = new Set(["set_active_place", "list_events"]);

/**
 * Whether to register a tool. Over stdio, all of them: its one client sees what
 * exists, and the write gate refuses writes. A shared session never gets
 * SINGLE_CLIENT_TOOLS, and with writes off gets only tools annotated read-only.
 */
function offersTool(ctx: ToolContext, name: string, annotations: ToolAnnotations): boolean {
  if (!ctx.shared) return true;
  if (SINGLE_CLIENT_TOOLS.has(name)) return false;
  return annotations.readOnlyHint === true || envFlag("ARCUS_ENABLE_WRITE");
}

/** A tool() function for server that runs every handler through withErrorHandling */
export function toolRegistrar(server: McpServer, ctx: ToolContext) {
  return function tool<Args extends ZodRawShape>(
    name: string,
    config: ToolConfig<Args>,
    handler: (args: z.objectOutputType<Args, ZodTypeAny>) => Promise<CallToolResult>
  ): void {
    if (!offersTool(ctx, name, config.annotations)) return;
    server.registerTool(name, config, withErrorHandling(handler) as never);
  };
}
