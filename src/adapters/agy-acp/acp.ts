/**
 * Agent Client Protocol (v1) framing for the official Antigravity CLI (`agy acp`).
 *
 * `agy acp` speaks newline-delimited JSON-RPC 2.0 on stdin/stdout. One ACP session answers one
 * turn: initialize -> session/new -> session/set_config_option (model, then thought level) ->
 * session/prompt, with session/update notifications streaming in between. This module is pure: it
 * never spawns a process, never touches the network and never sees a credential (the CLI owns its
 * own sign-in), so the framing and the terminal table are testable against captured lines.
 *
 * Framing descends from the retired Devin CLI ACP module (f97612c956^:src/adapters/devin-cli/acp.ts)
 * with three deliberate departures: frames are dispatched by shape rather than by numeric id (both
 * directions may reuse an id), stop reasons map through a complete terminal table instead of passing
 * through, and nothing child-authored ever reaches an error message.
 */
import { renderReplay, MAX_ACP_PROMPT_BYTES, type ReplayBlock, type AcpPromptStats } from "./replay";
export { type AcpPromptStats, AcpPromptTooLarge, MAX_ACP_PROMPT_BYTES, ACP_TRUNCATION_NOTICE } from "./replay";
import { parseDataUrl } from "../image";
import { parseAgyVersion, versionAtLeast } from "./binary";
import { classifyAgyPromptError, type AgyRecoveryPlan } from "./recovery";
import type { AdapterEvent, OcxParsedRequest, OcxToolCall, OcxToolResultMessage, OcxUsage } from "../../types";

/** Hard ceiling on a single buffered stdout line. */
export const MAX_ACP_LINE_BYTES = 8 * 1024 * 1024;
/** Hard ceiling on total stdout bytes consumed for one turn. */
export const MAX_ACP_TOTAL_BYTES = 64 * 1024 * 1024;
/** @deprecated Use MAX_ACP_PROMPT_BYTES. */
export const MAX_ACP_PROMPT_CHARS = MAX_ACP_PROMPT_BYTES;
/** Hard ceiling on base64-encoded bytes for one inline ACP image block. */
export const MAX_ACP_IMAGE_ENCODED_BYTES = 4 * 1024 * 1024;
/** Hard ceiling on aggregate base64-encoded bytes across all inline ACP image blocks in one prompt. */
export const MAX_ACP_TOTAL_IMAGE_ENCODED_BYTES = 6 * 1024 * 1024;
/** Hard ceiling on inline image parts considered for one ACP prompt. */
export const MAX_ACP_IMAGES = 100;
/** ACP v1 "Authentication required". */
export const ACP_AUTH_REQUIRED = -32000;
/** JSON-RPC "Method not found". */
export const ACP_METHOD_NOT_FOUND = -32601;

export type JsonRpcId = number | string;
type Frame = Record<string, unknown>;

export function initializeFrame(id: JsonRpcId, clientVersion: string): Frame {
  // No client capabilities: the CLI must not delegate file system or terminal work to this proxy.
  return {
    jsonrpc: "2.0", id, method: "initialize",
    params: { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: "opencodex", version: clientVersion } },
  };
}

export type AcpSystemPromptMode = "session" | "antigravity_meta";

/** Startup opt-in affects admission only, never ACP permissions or session ownership. */
export const AGY_ACP_DELEGATION = process.env.OCX_AGY_ACP_DELEGATION === "1";

export const AGY_CLIENT_TOOL_DISABLED_BUILTINS = [
  "read_file", "write_file", "edit_file", "run_command", "manage_task", "run_workflow",
  "define_subagent", "invoke_subagent", "manage_subagents", "send_message", "ask_question",
  "update_steps", "swarm", "list_resources", "read_resource",
] as const;

export function agyDisabledTools(version?: string, restrictLocalBuiltins = false): string[] {
  const parsed = version === undefined ? undefined : parseAgyVersion(version);
  const disabled = parsed && versionAtLeast(parsed, [1, 4, 2]) && !versionAtLeast(parsed, [1, 4, 6])
    ? ["run_workflow", "schedule"] : ["schedule"];
  return restrictLocalBuiltins ? [...new Set([...disabled, ...AGY_CLIENT_TOOL_DISABLED_BUILTINS])] : disabled;
}

export function detectAcpSystemPromptMode(agentCapabilities: unknown): AcpSystemPromptMode | undefined {
  if (!agentCapabilities || typeof agentCapabilities !== "object") return undefined;
  const caps = agentCapabilities as {
    sessionCapabilities?: { systemPrompt?: unknown };
    _meta?: { antigravity?: { systemPrompt?: { append?: unknown } } };
  };
  if (caps.sessionCapabilities?.systemPrompt && typeof caps.sessionCapabilities.systemPrompt === "object") return "session";
  if (caps._meta?.antigravity?.systemPrompt?.append === true) return "antigravity_meta";
}

export function sessionNewFrame(id: JsonRpcId, cwd: string, systemPrompt?: string, mcpServers: readonly object[] = [],
  systemPromptMode: AcpSystemPromptMode = "session", version?: string, restrictLocalBuiltins = false): Frame {
  const antigravity: Frame = { disabledTools: agyDisabledTools(version, restrictLocalBuiltins || mcpServers.length > 0) };
  const params: Frame = { cwd, mcpServers, _meta: { antigravity } };
  if (systemPrompt) {
    if (systemPromptMode === "antigravity_meta") antigravity.systemPrompt = { append: systemPrompt };
    else params.systemPrompt = { mode: "append", content: [{ type: "text", text: systemPrompt }] };
  }
  return { jsonrpc: "2.0", id, method: "session/new", params };
}

export function sessionResumeFrame(id: JsonRpcId, sessionId: string, cwd: string, mcpServers: readonly object[] = [], version?: string,
  method: "session/resume" | "session/load" = "session/resume", restrictLocalBuiltins = false): Frame {
  const disabledTools = agyDisabledTools(version, restrictLocalBuiltins || mcpServers.length > 0);
  return { jsonrpc: "2.0", id, method, params: { sessionId, cwd, mcpServers, _meta: { antigravity: { disabledTools } } } };
}

export function setConfigOptionFrame(id: JsonRpcId, sessionId: string, configId: string, value: string): Frame {
  return { jsonrpc: "2.0", id, method: "session/set_config_option", params: { sessionId, configId, value } };
}

export function sessionPromptFrame(id: JsonRpcId, sessionId: string, prompt: string | AcpPromptBlock[]): Frame {
  return { jsonrpc: "2.0", id, method: "session/prompt", params: { sessionId, prompt: typeof prompt === "string" ? [{ type: "text", text: prompt }] : prompt } };
}

export function sessionCancelFrame(sessionId: string): Frame {
  return { jsonrpc: "2.0", method: "session/cancel", params: { sessionId } };
}

/**
 * The only answer to session/request_permission: cancelled. A headless proxy turn has nobody to
 * approve a tool, and the CLI's own permission engine (request-review) is the boundary this provider
 * relies on, so every ask is refused. No option is ever selected, allow-shaped or otherwise.
 */
export function permissionCancelledFrame(id: JsonRpcId): Frame {
  return { jsonrpc: "2.0", id, result: { outcome: { outcome: "cancelled" } } };
}

/** Fixed answer to any other agent-to-client request (fs/*, terminal/*, ...): never executed here. */
export function methodNotFoundFrame(id: JsonRpcId): Frame {
  return { jsonrpc: "2.0", id, error: { code: ACP_METHOD_NOT_FOUND, message: "Method not found" } };
}

export type AcpReplyError = { code?: unknown; message?: string; signInRequired?: boolean; recovery?: AgyRecoveryPlan };

/** Match only the CLI's targeted diagnostics; never surface child-authored error text. */
export function sessionReadFailure(error: AcpReplyError, id: string): "missing" | "try-load" | undefined {
  if (error.code === -32002 && error.message === `Session not found: ${id}`) return "missing";
  if (error.code === -32603 && error.message === `Failed to read session ${id}; retry, or load it with session/load`) return "try-load";
}

export type ClassifiedFrame =
  | { kind: "request"; id: JsonRpcId; method: string; params: unknown }
  | { kind: "notification"; method: string; params: unknown }
  | { kind: "response"; id: JsonRpcId; result?: unknown; error?: AcpReplyError }
  | { kind: "invalid" };

const isId = (value: unknown): value is JsonRpcId =>
  (typeof value === "number" && Number.isSafeInteger(value)) || (typeof value === "string" && value.length > 0 && value.length <= 128);

/** Classify by JSON-RPC shape: a method with an id is a request, without one a notification. */
export function classifyFrame(frame: unknown): ClassifiedFrame {
  if (!frame || typeof frame !== "object" || Array.isArray(frame)) return { kind: "invalid" };
  const f = frame as Frame;
  if (typeof f.method === "string") {
    if (f.id === undefined) return { kind: "notification", method: f.method, params: f.params };
    return isId(f.id) ? { kind: "request", id: f.id, method: f.method, params: f.params } : { kind: "invalid" };
  }
  if (isId(f.id) && ("result" in f || "error" in f)) {
    const raw = f.error && typeof f.error === "object" ? f.error as { code?: unknown; message?: unknown } : undefined;
    const error: AcpReplyError | undefined = raw ? { code: raw.code } : undefined;
    const recovery = raw && classifyAgyPromptError(raw);
    if (error && recovery) error.recovery = recovery;
    if (raw && error && typeof raw.message === "string") {
      if (raw.code === -32603 && raw.message.startsWith("No browser is available here")) error.signInRequired = true;
      // Only these bounded, targeted diagnostics can be examined by the restore path.
      else if (raw.message.length <= 2048 && ((raw.code === -32002 && raw.message.startsWith("Session not found: "))
        || (raw.code === -32603 && raw.message.startsWith("Failed to read session ")))) error.message = raw.message;
    }
    return { kind: "response", id: f.id, ...(error ? { error } : { result: f.result }) };
  }
  return { kind: "invalid" };
}

/** Fence a block label so a message body cannot forge one. */
function fence(label: string, body: string): string {
  return `[${label}]\n${body.replace(/^\[(System|User|Assistant|Tool)\]/gm, " $&")}`;
}

/** The system text of a parsed request, or "" when there is none. */
export function acpSystemText(parsed: OcxParsedRequest): string {
  return parsed.context.systemPrompt?.filter(line => line.trim().length > 0).join("\n") ?? "";
}

const CODEX_METADATA_TAGS = [
  "environment_context", "collaboration_mode", "skills_instructions", "plugins_instructions", "apps_instructions",
  "app-context", "model_switch", "multi_agent_mode", "permissions instructions", "memory_instructions",
  "codex_internal_context", "recommended_plugins", "system-reminder", "turn_aborted", "user_instructions", "INSTRUCTIONS",
];
const AGENTS_MD_HEADER = "# AGENTS.md instructions";

/** Recognize only complete metadata envelopes. Their content cannot prove provenance. */
export function isCodexMetadataUserText(text: string): boolean {
  let pos = 0;
  const skipWhitespace = () => { while (pos < text.length && /\s/.test(text[pos]!)) pos++; };
  skipWhitespace();
  if (pos === text.length) return false;
  while (pos < text.length) {
    if (text.startsWith(AGENTS_MD_HEADER, pos)) {
      const nl = text.indexOf("\n", pos);
      if (nl < 0) return false;
      const suffix = text.slice(pos + AGENTS_MD_HEADER.length, nl).replace(/\r$/, "");
      if (suffix.trim() && !suffix.startsWith(" for ")) return false;
      pos = nl + 1;
      skipWhitespace();
      if (!text.startsWith("<INSTRUCTIONS", pos)) return false;
    }
    if (text[pos] !== "<") return false;
    const tag = CODEX_METADATA_TAGS.find(name => text.startsWith(name, pos + 1));
    if (!tag) return false;
    const start = pos + 1 + tag.length;
    if (!/[>\s/]/.test(text[start] ?? "")) return false;
    const end = text.indexOf(">", start);
    if (end < 0 || text.slice(start, end).includes("<")) return false;
    if (text[start] === "/" && start !== end - 1) return false;
    pos = end + 1;
    if (text[end - 1] !== "/") {
      const close = `</${tag}>`;
      const at = text.indexOf(close, pos);
      if (at < 0) return false;
      pos = at + close.length;
    }
    skipWhitespace();
  }
  return true;
}

type BudgetObserver = (stats: AcpPromptStats) => void;

/**
 * Flatten the conversation into the single text block one ACP prompt carries. ACP has no
 * multi-message history on session/prompt. System text is included only when the CLI did not
 * advertise `sessionCapabilities.systemPrompt` (then it travels on session/new instead, never both).
 */
export function buildAcpPrompt(parsed: OcxParsedRequest, includeSystem: boolean, imagePattern?: RegExp, budget = MAX_ACP_PROMPT_BYTES,
  requireAll: boolean | BudgetObserver = false, onClipped?: BudgetObserver): string {
  const messages = parsed.context.messages;
  const userTexts = messages.map(m => m.role !== "user" ? "" : (typeof m.content === "string" ? m.content
    : m.content.map(part => part.type === "text" ? part.text : "").join("\n")).trim());
  const substantive = (text: string) => !!text && !isCodexMetadataUserText(text);
  const latestRequest = userTexts.findLastIndex(substantive);
  const lastUser = userTexts.findLastIndex(Boolean);
  const latestUser = latestRequest >= 0 ? latestRequest : lastUser;
  let latestUserBlock = -1;
  const userTurnStart = messages.slice(0, lastUser).findLastIndex(m => m.role === "assistant" || m.role === "toolResult") + 1;
  const blocks: ReplayBlock[] = [];
  const callGroups = new Map<string, number>();
  const system = includeSystem ? acpSystemText(parsed) : "";
  if (system) blocks.push({ text: fence("System", system), required: true });

  // A short "go ahead" can refer to both an earlier request and the preceding proposal.
  const before = messages.slice(0, Math.max(latestUser, 0));
  const priorUser = userTexts.slice(0, before.length).findLastIndex(substantive);
  const priorReply = before.findLastIndex(m => m.role === "assistant" && m.content.some(p => p.type === "text"));
  for (const [index, message] of messages.entries()) {
    const required = requireAll === true || index === latestUser || (message.role === "user" && index >= userTurnStart) || index === messages.length - 1 || message.role === "developer";
    const anchor = index === priorUser || index === priorReply || (message.role === "user" && index > latestRequest);
    if (index === latestUser) latestUserBlock = blocks.length;
    if (message.role === "toolResult") {
      const body = toolResultText(message.content);
      const status = message.isError ? " error" : "";
      blocks.push({ text: fence("Tool", `[result${status} id=${message.toolCallId}]\n${body}`), required,
        group: callGroups.get(message.toolCallId), toolResult: true });
      continue;
    }
    const parts = typeof message.content === "string" ? [] : message.content;
    let text = typeof message.content === "string" ? message.content
      : parts.map(p => p.type === "text" ? p.text : "").filter(Boolean).join("\n");
    if (message.role === "assistant") {
      for (const part of message.content) if (part.type === "toolCall") callGroups.set(part.id, index);
      const calls = message.content.filter((p): p is OcxToolCall => p.type === "toolCall")
        .map(c => `[call ${c.name} id=${c.id}]\n${JSON.stringify(c.arguments ?? {})}`);
      text = [text, ...calls].filter(Boolean).join("\n\n");
    }
    if (!text.trim()) continue;
    const label = message.role === "assistant" ? "Assistant" : message.role === "developer" ? "System" : "User";
    blocks.push({ text: fence(label, text), required, anchor, group: index });
  }
  return renderReplay(blocks, budget, imagePattern, latestUserBlock, typeof requireAll === "function" ? requireAll : onClipped);
}

export type AcpImageBlock = { type: "image"; data: string; mimeType: string };
export type AcpPromptBlock = { type: "text"; text: string } | AcpImageBlock;
function toolResultText(content: OcxToolResultMessage["content"] | undefined): string {
  if (!content || typeof content === "string") return content ?? "";
  return content.map(part => {
    switch (part.type) {
      case "text": case "document": case "audio": return part.text;
      case "image": return "[image]";
      case "video": return "[video]";
      default: return "";
    }
  }).join("\n");
}

export class UnsupportedAcpMedia extends Error {}

const SAFE_ACP_IMAGE_MIME = /^image\/[a-z0-9.+-]+$/i;
const MAX_ACP_IMAGE_MIME_LENGTH = 64;
const VALID_ACP_IMAGE_BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

export function parseAcpInlineImage(url: string) {
  const image = parseDataUrl(url);
  if (!image || image.mediaType.length > MAX_ACP_IMAGE_MIME_LENGTH || !SAFE_ACP_IMAGE_MIME.test(image.mediaType)
    || !image.base64 || image.base64.length % 4 === 1 || (image.base64.includes("=") && image.base64.length % 4 !== 0)
    || !VALID_ACP_IMAGE_BASE64.test(image.base64)) return undefined;
  return image;
}

export function acpInlineImage(url: string): AcpImageBlock {
  const image = parseAcpInlineImage(url);
  if (!image) {
    throw new UnsupportedAcpMedia("Gemini ACP requires inline image attachments in user messages or tool results.");
  }
  if (image.base64.length > MAX_ACP_IMAGE_ENCODED_BYTES) throw new UnsupportedAcpMedia("An inline image exceeds the ACP per-image encoded byte limit.");
  return { type: "image", data: image.base64, mimeType: image.mediaType };
}

/** Preserve the transcript positions of images, including MCP tool results.
 * Compact text with the existing history policy before substituting image bytes.
 */
export function acpPromptBlocks(parsed: OcxParsedRequest, includeSystem: boolean, prefix?: string, requireAll: boolean | BudgetObserver = false,
  budget = MAX_ACP_PROMPT_BYTES, onClipped?: BudgetObserver): AcpPromptBlock[] {
  const observe = typeof requireAll === "function" ? requireAll : onClipped;
  const prefixBytes = prefix ? Buffer.byteLength(prefix) + 2 : 0;
  const images: string[] = [];
  let totalImageBytes = 0;
  const marker = crypto.randomUUID();
  const messages = parsed.context.messages.map(message => {
    if (message.role === "assistant" || typeof message.content === "string") return message;
    const content = message.content.map(part => {
      if (part.type === "document") return { type: "text" as const, text: part.text };
      if (part.type !== "image") return part;
      if (message.role === "developer") throw new UnsupportedAcpMedia("Gemini ACP requires inline image attachments in user messages or tool results.");
      if (images.length >= MAX_ACP_IMAGES) {
        throw new UnsupportedAcpMedia(`An ACP prompt supports at most ${MAX_ACP_IMAGES} inline images.`);
      }
      const index = images.push(part.imageUrl) - 1;
      return { type: "text" as const, text: marker + index + marker };
    });
    return { ...message, content };
  });
  const pattern = new RegExp(marker + "(\\d+)" + marker, "g");
  const text = buildAcpPrompt({ ...parsed, context: { ...parsed.context, messages } }, includeSystem, images.length ? pattern : undefined,
    budget - prefixBytes, requireAll === true, observe && (stats => observe({ ...stats,
      ingressBytes: stats.ingressBytes + prefixBytes, promptBytes: stats.promptBytes + prefixBytes, budgetBytes: budget,
    })));
  const blocks: AcpPromptBlock[] = [];
  if (prefix) blocks.push({ type: "text", text: prefix + "\n\n" });
  let offset = 0;
  for (const match of text.matchAll(pattern)) {
    if (match.index > offset) blocks.push({ type: "text", text: text.slice(offset, match.index) });
    const image = acpInlineImage(images[Number(match[1])]!);
    totalImageBytes += image.data.length;
    if (totalImageBytes > MAX_ACP_TOTAL_IMAGE_ENCODED_BYTES) {
      throw new UnsupportedAcpMedia("Inline images exceed the ACP aggregate encoded byte limit.");
    }
    blocks.push(image);
    offset = match.index + match[0].length;
  }
  if (offset < text.length) blocks.push({ type: "text", text: text.slice(offset) });
  return blocks;
}

function chunkText(content: unknown): string {
  if (typeof content === "string") return content;
  if (content && typeof content === "object") {
    const text = (content as { text?: unknown }).text;
    if (typeof text === "string") return text;
  }
  return "";
}

/**
 * Translate one session/update (other than config_option_update, which the driver owns) into
 * adapter events. The CLI's own tool calls are not client tools: the agent runs them inside its
 * session under its own permission engine, so they become heartbeats (proof of life) and never
 * tool_call_start, which would ask Codex to run something the agent already decided.
 */
export function acpUpdateToEvents(update: Record<string, unknown>): AdapterEvent[] {
  const kind = update.sessionUpdate;
  if (kind === "agent_message_chunk") {
    const text = chunkText(update.content);
    return text ? [{ type: "text_delta", text }] : [];
  }
  if (kind === "agent_thought_chunk") {
    const text = chunkText(update.content);
    return text ? [{ type: "thinking_delta", thinking: text }] : [];
  }
  if (typeof kind === "string") return [{ type: "heartbeat" }];
  return [];
}

function nonNegativeToken(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

export function mapAcpUsage(raw: unknown): OcxUsage | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const u = raw as Record<string, unknown>;
  const input = nonNegativeToken(u.inputTokens);
  const output = nonNegativeToken(u.outputTokens);
  const cachedRead = nonNegativeToken(u.cachedReadTokens);
  const cachedWrite = nonNegativeToken(u.cachedWriteTokens);
  const thought = nonNegativeToken(u.thoughtTokens);
  // ACP excludes cache reads/writes from input; OcxUsage includes them.
  const inputTokens = (input ?? 0) + (cachedRead ?? 0) + (cachedWrite ?? 0);
  const outputTokens = output ?? 0;
  const hasPositive = inputTokens > 0 || outputTokens > 0 || (thought ?? 0) > 0;
  if (!hasPositive || !Number.isSafeInteger(inputTokens) || !Number.isSafeInteger(inputTokens + outputTokens)) return undefined;
  return {
    inputTokens,
    outputTokens,
    ...(cachedRead !== undefined ? { cachedInputTokens: cachedRead, cacheReadInputTokens: cachedRead } : {}),
    ...(cachedWrite !== undefined ? { cacheCreationInputTokens: cachedWrite } : {}),
    ...(thought !== undefined ? { reasoningOutputTokens: thought } : {}),
  };
}

/** Sum measured sends, not absolute context sizes. Optional counters remain absent if neither send reports them. */
export function addAcpMeasuredUsage(previous: OcxUsage | undefined, next: OcxUsage): OcxUsage {
  if (!previous) return next;
  const total: OcxUsage = {
    inputTokens: previous.inputTokens + next.inputTokens,
    outputTokens: previous.outputTokens + next.outputTokens,
  };
  for (const field of ["cachedInputTokens", "cacheReadInputTokens", "cacheCreationInputTokens", "reasoningOutputTokens"] as const) {
    if (previous[field] !== undefined || next[field] !== undefined) total[field] = (previous[field] ?? 0) + (next[field] ?? 0);
  }
  return total;
}

/** Extract mid-turn token or context-size accounting from an ACP `usage_update` notification. */
export function mapAcpUsageUpdate(update: Record<string, unknown>, current?: OcxUsage): OcxUsage | undefined {
  if (update.sessionUpdate !== "usage_update") return undefined;
  const mapped = mapAcpUsage(update.usage);
  const used = nonNegativeToken(update.used);
  if (mapped) {
    return used !== undefined && used > 0 ? { ...mapped, contextTotalTokens: used } : mapped;
  }
  if (used !== undefined && used > 0) {
    return current ? { ...current, contextTotalTokens: used } : { inputTokens: used, outputTokens: 0, contextTotalTokens: used };
  }
  return undefined;
}

export type AcpFailureCode =
  | "agy_acp_turn_limit" | "agy_acp_cancelled" | "agy_acp_protocol" | "agy_login_required" | "agy_acp_harness_failed"
  | "agy_acp_model_unproven" | "agy_acp_model_switched" | "agy_acp_unsupported_selection" | "agy_acp_unavailable";

export type AcpTerminal =
  | { kind: "done"; stopReason?: "max_tokens" }
  | { kind: "refusal" }
  | { kind: "aborted" }
  | { kind: "error"; code: AcpFailureCode };

/**
 * Only end_turn and max_tokens complete an answer. A refusal ends the turn without retry.
 * A turn limit, an unrequested cancellation and anything unrecognised are errors.
 */
export function acpTerminal(stopReason: unknown, callerAborted: boolean): AcpTerminal {
  switch (stopReason) {
    case "end_turn": return { kind: "done" };
    case "max_tokens": return { kind: "done", stopReason: "max_tokens" };
    case "refusal": return { kind: "refusal" };
    case "max_turn_requests": return { kind: "error", code: "agy_acp_turn_limit" };
    case "cancelled": return callerAborted ? { kind: "aborted" } : { kind: "error", code: "agy_acp_cancelled" };
    default: return { kind: "error", code: "agy_acp_protocol" };
  }
}
