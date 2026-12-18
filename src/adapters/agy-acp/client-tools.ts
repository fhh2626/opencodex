import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { CODE_MODE_EXEC_TOOL_NAME, declaresCodeModeExec, namespacedToolName, type AdapterEvent, type OcxParsedRequest, type OcxTool } from "../../types";
import { debugProviderDiagnostic } from "../../lib/debug";
import { jsonUtf8Bytes } from "../../lib/json-byte-size";
import { TRANSLATOR_MAX_CALL_ARGUMENT_BYTES } from "../../lib/translator-budget";
import { parseToolCatalog } from "../codebuddy/mcp-server";
import { buildCodeBuddyToolBridge, CODEBUDDY_MCP_TOOL_PREFIX, CODEBUDDY_MCP_SERVER_NAME, CODEBUDDY_TOOL_LIMITS } from "../codebuddy/tool-bridge";
import { codeBuddyMcpInvocation } from "../coding-agent/turn";

const TOOL_ARGUMENT_SHAPE = { maxDepth: 64, maxNodes: 10_000 };
export const CLIENT_TOOL_RESTRICTION = 'Do not use the Antigravity CLI’s own tools to perform work or call MCP servers directly from the CLI, even as a fallback.';
export const NO_CLIENT_TOOL_INSTRUCTION = [
  'No client tools are available for this turn. Answer without tools or explain what is unavailable.',
  CLIENT_TOOL_RESTRICTION,
].join("\n");
const LAZY_MCP_TOOL_NAME = "call_mcp_tool";
const CODE_MODE_WAIT_TOOL_NAME = "wait";
const MAX_REDUCED_EXEC_DESCRIPTION_BYTES = 16 * 1024;
const REDUCED_EXEC_DESCRIPTION_MARKER = "\n[...description truncated; discover the remaining nested helpers from ALL_TOOLS inside exec]";

/** A client tool catalog that cannot be staged. The message is fixed text, safe to return to the client. */
export class AgyToolCatalogError extends Error {}

function tooManyTools(count: number): AgyToolCatalogError {
  return new AgyToolCatalogError(`The client tool catalog has ${count} tools; the Antigravity CLI (ACP) provider can expose at most ${CODEBUDDY_TOOL_LIMITS.maxTools}. Disable unused MCP servers or tools, or use Codex code mode.`);
}

function boundedDescription(text: string): string {
  if (Buffer.byteLength(text, "utf8") <= MAX_REDUCED_EXEC_DESCRIPTION_BYTES) return text;
  const budget = MAX_REDUCED_EXEC_DESCRIPTION_BYTES - Buffer.byteLength(REDUCED_EXEC_DESCRIPTION_MARKER, "utf8");
  let used = 0;
  let end = 0;
  for (const char of text) {
    const bytes = Buffer.byteLength(char, "utf8");
    if (used + bytes > budget) break;
    used += bytes;
    end += char.length;
  }
  return text.slice(0, end) + REDUCED_EXEC_DESCRIPTION_MARKER;
}

/**
 * Automatic tool choice over the bridge's tool cap. A Codex code-mode catalog (one bare freeform `exec` whose
 * description advertises the nested `ALL_TOOLS` discovery API, and no bare shell bridge) reaches its helpers as
 * `tools.<name>(...)` inside exec, so only exec and its `wait` companion are staged. Such a catalog used to
 * fail the whole turn; any other oversized automatic catalog still fails, with an actionable message.
 * Explicit selections (a named tool, allowed tools, "none") keep the bridge's own semantics and cap.
 */
function boundedCatalog(parsed: OcxParsedRequest): { request: OcxParsedRequest; declared?: number } {
  const tools = parsed.context.tools;
  const choice = parsed.options.toolChoice;
  if (!Array.isArray(tools) || tools.length <= CODEBUDDY_TOOL_LIMITS.maxTools) return { request: parsed };
  if (choice === "none" || (typeof choice === "object" && choice !== null)) return { request: parsed };
  if (choice === "required") throw tooManyTools(tools.length);
  if (tools.some(tool => !tool || typeof tool !== "object" || typeof tool.name !== "string")) {
    throw new AgyToolCatalogError("The client tool catalog contains an invalid tool definition.");
  }
  const identities = tools.map(tool => namespacedToolName(tool.namespace, tool.name));
  const declared = new Set(identities);
  if (declared.size !== identities.length) throw new AgyToolCatalogError("The client tool catalog declares the same tool name more than once.");
  const exec = tools.find(tool => !tool.namespace && tool.name === CODE_MODE_EXEC_TOOL_NAME);
  if (!exec || exec.freeform !== true || !declaresCodeModeExec(declared)
    || typeof exec.description !== "string" || !exec.description.includes("ALL_TOOLS")) {
    throw tooManyTools(tools.length);
  }
  const wait = tools.find(tool => !tool.namespace && tool.name === CODE_MODE_WAIT_TOOL_NAME);
  const kept: OcxTool[] = [{ ...exec, description: boundedDescription(exec.description) }, ...(wait ? [wait] : [])];
  return { request: { ...parsed, context: { ...parsed.context, tools: kept } }, declared: tools.length };
}

// Gemini requires `items` on array parameters; `{}` keeps the client's element contract open instead of guessing a type.
function fillMissingArrayItems(value: unknown): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  const copy: Record<string, unknown> = { ...value };
  for (const key of ["properties", "patternProperties", "$defs", "definitions"]) {
    const entries = copy[key];
    if (entries && typeof entries === "object" && !Array.isArray(entries)) {
      copy[key] = Object.fromEntries(Object.entries(entries).map(([name, schema]) => [name, fillMissingArrayItems(schema)]));
    }
  }
  for (const key of ["items", "prefixItems", "anyOf", "oneOf", "allOf"]) {
    const entry = copy[key];
    if (Array.isArray(entry)) copy[key] = entry.map(fillMissingArrayItems);
    else if (key === "items") copy[key] = fillMissingArrayItems(entry);
  }
  for (const key of ["additionalProperties", "unevaluatedProperties", "additionalItems", "not", "if", "then", "else", "contains", "propertyNames"]) {
    if (key in copy) copy[key] = fillMissingArrayItems(copy[key]);
  }
  const type = copy.type;
  if ((type === "array" || (Array.isArray(type) && type.includes("array"))) && copy.items === undefined) copy.items = {};
  return copy;
}

// Adapt the capture-only MCP transport from OpenCodex PR 8776. The client
// executes the resulting structured call with its regular sandbox and approvals.
export async function stageClientTools(parsed: OcxParsedRequest, tmp: string) {
  const { request, declared } = boundedCatalog(parsed);
  const bridge = buildCodeBuddyToolBridge(request);
  if (declared !== undefined) debugProviderDiagnostic("agy-acp", "tool-catalog", { declared, exposed: bridge.tools.length });
  const ordered = [...bridge.tools].sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
  const names = new Map(ordered.map(tool => [
    `mcp_${CODEBUDDY_MCP_SERVER_NAME}_${tool.name}`,
    { wire: bridge.emittedNameMap.get(CODEBUDDY_MCP_TOOL_PREFIX + tool.name)!, schema: tool.inputSchema },
  ]));
  const lazyNames = new Map(ordered.map(tool => [
    tool.name,
    { wire: bridge.emittedNameMap.get(CODEBUDDY_MCP_TOOL_PREFIX + tool.name)!, schema: tool.inputSchema },
  ]));
  const servers = [];
  if (names.size) {
    const catalog = join(tmp, "client-tools.json");
    const tools = ordered.map(tool => ({ ...tool, inputSchema: fillMissingArrayItems(tool.inputSchema) }));
    const text = JSON.stringify(tools);
    // Filling missing `items` can grow a schema past the capture helper's limits.
    parseToolCatalog(text);
    await writeFile(catalog, text, { mode: 0o600, flag: "wx" });
    const helper = fileURLToPath(new URL("../codebuddy/mcp-server.ts", import.meta.url));
    servers.push({ name: CODEBUDDY_MCP_SERVER_NAME, command: process.execPath, args: codeBuddyMcpInvocation(helper, catalog), env: [] });
  }
  function capture(raw: unknown): { id: string; hostId: string; events: AdapterEvent[] } | undefined {
    if (!raw || typeof raw !== "object") return;
    const call = raw as Record<string, unknown>;
    if (typeof call.name !== "string" || typeof call.toolCallId !== "string" || !call.toolCallId.trim()) return;
    if (call.status === "failed" || call.status === "cancelled") return;
    const rawInput = call.rawInput ?? call.args;
    if (!rawInput || typeof rawInput !== "object" || Array.isArray(rawInput)) return;
    let tool = names.get(call.name);
    let input: unknown = rawInput;
    if (!tool && call.name === LAZY_MCP_TOOL_NAME) {
      const envelope = rawInput as Record<string, unknown>;
      if (envelope.ServerName !== CODEBUDDY_MCP_SERVER_NAME || typeof envelope.ToolName !== "string") return;
      const bare = lazyNames.get(envelope.ToolName);
      const qualified = names.get(envelope.ToolName);
      if (bare && qualified && bare.wire !== qualified.wire) return;
      tool = bare ?? qualified;
      input = Object.hasOwn(envelope, "Arguments") ? envelope.Arguments : {};
    }
    if (!tool || !input || typeof input !== "object" || Array.isArray(input)) return;
    const args = { ...input } as Record<string, unknown>;
    const props = tool.schema.properties;
    if (!(props && typeof props === "object" && Object.hasOwn(props, "toolSummary"))) delete args.toolSummary;
    jsonUtf8Bytes(args, TRANSLATOR_MAX_CALL_ARGUMENT_BYTES, TOOL_ARGUMENT_SHAPE);
    // Each ACP session may number calls starting at one. Responses ids must be unique across sessions.
    const hostId = "call_" + randomUUID().replaceAll("-", "");
    return { id: call.toolCallId, hostId, events: [
      { type: "tool_call_start", id: hostId, name: tool.wire },
      { type: "tool_call_delta", arguments: JSON.stringify(args) },
      { type: "tool_call_end" },
    ] };
  }
  const hostRead = bridge.tools.find(tool => bridge.emittedNameMap.get(CODEBUDDY_MCP_TOOL_PREFIX + tool.name) === "read");
  const instruction = names.size ? [
    'For this turn, use only the tools the client exposes through the "opencodex" MCP server. This includes both the client’s own tools and tools from MCP servers connected to the client, as long as they are listed below. Disregard tool lists from earlier turns.',
    CLIENT_TOOL_RESTRICTION,
    'Always use the tools of the "opencodex" MCP server for local file, directory, and command work; never call built-in file or command tools. The temporary workspace is separate and built-in local tool permissions are denied.',
    'Call a listed alias directly, or use call_mcp_tool only to reach a listed tool on the "opencodex" server. If no listed tool fits, answer without tools when possible or explain what is unavailable.',
    ...(hostRead ? [`Host file reads, including skill files outside the project, must use the supplied client read tool. Call mcp_${CODEBUDDY_MCP_SERVER_NAME}_${hostRead.name} or use call_mcp_tool with ServerName=${CODEBUDDY_MCP_SERVER_NAME}, ToolName=${hostRead.name}, and the client read arguments. Do not use native read_file for host paths; the CLI runs in a separate empty workspace and cannot approve those reads.`] : []),
    parsed.options.parallelToolCalls === false ? 'Use one client tool at a time.'
      : 'Independent client tool calls may run in parallel. Wait for results before making dependent calls.',
    'Continue from actual results; report command output and changes you have verified.',
    'This is a replay of the same App conversation. Apply the latest user request to the preceding proposal. A clear go-ahead authorizes that proposal within its scope; preserve host approvals and sandbox limits.',
    'Tool calls and results are execution records. Use the actual outputs and exit codes. When the requested work and checks are complete, return the result and end the turn. Repeat a check only if something changed or the result left a specific question unanswered.',
    ...(declared !== undefined ? [
      `The client declared ${declared} tools, more than this bridge can list. Only its code-mode exec tool${bridge.tools.length > 1 ? " and wait" : ""} is listed here: call every other helper inside exec as tools.<name>(...) and discover the available helpers from ALL_TOOLS.`,
    ] : []),
    'The following pairs map client tool names to their callable MCP names:',
    JSON.stringify(Array.from(names, ([alias, tool]) => [tool.wire, alias])),
  ].join("\n") : NO_CLIENT_TOOL_INSTRUCTION;
  return { servers, instruction, required: bridge.requireToolCall, hasHostRead: !!hostRead, capture };
}
