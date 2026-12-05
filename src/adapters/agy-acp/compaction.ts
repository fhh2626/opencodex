import { createHmac } from "node:crypto";
import type { OcxMessage, OcxParsedRequest } from "../../types";

export const PI_SUMMARY_INSTRUCTION = "You are a context summarization assistant. Your task is to read a conversation between a user and an AI assistant, then produce a structured summary following the exact format specified.";
export const PI_SUMMARY_MESSAGE = "The conversation history before this point was compacted into the following summary:";
const PI_SYSTEM = `${PI_SUMMARY_INSTRUCTION}\n\nDo NOT continue the conversation. Do NOT respond to any questions in the conversation. ONLY output the structured summary.`;
const PI_PROJECTION = `${PI_SUMMARY_MESSAGE}\n\n<summary>\n`;
const PI_TURN_PREFIX = "The messages above are earlier context from an ongoing conversation. Later messages are stored separately and do not need to be reconstructed.";
const PI_INITIAL = "The messages above are a conversation to summarize. Create a structured context checkpoint summary that another LLM will use to continue the work.";
const PI_UPDATE = "The messages above are NEW conversation messages to incorporate into the existing summary provided in <previous-summary> tags.";
const PI_SPLIT = "\n\n---\n\n**Turn Context (split turn):**\n\n";
export const MAX_SUMMARY_PROMPT_BYTES = 2 * 1024 * 1024;
export const MAX_SUMMARY_TEXT_BYTES = 128 * 1024;

const record = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
const summaryWireFields = new Set(["model", "input", "instructions", "stream", "store", "background", "include", "reasoning",
  "max_output_tokens", "prompt_cache_key", "prompt_cache_retention", "text", "tools", "tool_choice", "parallel_tool_calls",
  "temperature", "top_p", "service_tier"]);

function wireText(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  if (!Array.isArray(value) || !value.length) return;
  const parts = value.map(record);
  if (parts.some(part => !part || part.type !== "input_text" || typeof part.text !== "string"
    || Object.keys(part).some(key => key !== "type" && key !== "text"))) return;
  return parts.map(part => part!.text as string).join("\n");
}

/** A narrowly defined compatibility form for clients that implement compaction as a text generation.
 * A normal prompt mentioning summaries is not authority to create a standalone ACP conversation. */
export function isolatedSummaryInput(parsed: OcxParsedRequest): string | undefined {
  const body = record(parsed._rawBody);
  if (!body || Object.keys(body).some(key => !summaryWireFields.has(key)) || !Array.isArray(body.input)
    || (body.background !== undefined && body.background !== false)
    || (body.tools !== undefined && (!Array.isArray(body.tools) || body.tools.length !== 0))
    || (body.tool_choice !== undefined && body.tool_choice !== "none" && body.tool_choice !== "auto")
    || parsed.previousResponseId || parsed._cursorConversationId || parsed._cursorIsolateConversation
    || parsed._compactionRequest || parsed.context.tools?.length || parsed.options.textFormat) return;
  let system = body.instructions;
  let items = body.input;
  if (system === undefined && items.length === 2) {
    const instruction = record(items[0]);
    if (!instruction || (instruction.role !== "system" && instruction.role !== "developer")
      || !isWireMessage(instruction)) return;
    system = wireText(instruction.content);
    items = items.slice(1);
  }
  const user = items.length === 1 ? record(items[0]) : undefined;
  const text = user?.role === "user" && isWireMessage(user) ? wireText(user.content) : undefined;
  if (system === PI_SYSTEM && text && isPiSummaryInput(text)
    && parsed.context.messages.length === 1 && parsed.context.messages[0]?.role === "user") return text;
}

function isPiSummaryInput(text: string): boolean {
  if (text.startsWith("# Conversation\n")) return text.includes(`\n\n# Instructions\n${PI_TURN_PREFIX}\n\n`);
  if (!text.startsWith("<conversation>\n")) return false;
  return text.includes(`\n</conversation>\n\n${PI_INITIAL}\n\n`)
    || (text.includes("\n</conversation>\n\n<previous-summary>\n") && text.includes(`\n</previous-summary>\n\n${PI_UPDATE}\n\n`));
}

function isWireMessage(message: Record<string, unknown>): boolean {
  return (message.type === undefined || message.type === "message")
    && Object.keys(message).every(key => key === "type" || key === "role" || key === "content");
}

export function scopedSummaryDigest(secret: string, scope: string, kind: "input" | "answer", text: string): string {
  return createHmac("sha256", Buffer.from(secret, "hex")).update(JSON.stringify(["agy-summary/v1", scope, kind, text])).digest("hex");
}

export function plainMessageText(message: OcxMessage): string | undefined {
  if (typeof message.content === "string") return message.content;
  if (message.content.some(part => part.type !== "text")) return;
  return message.content.map(part => part.type === "text" ? part.text : "").join("\n");
}

export function projectedSummary(text: string): string | undefined {
  if (Buffer.byteLength(text, "utf8") > MAX_SUMMARY_TEXT_BYTES * 2 || !text.startsWith(PI_PROJECTION)
    || !text.endsWith("\n</summary>")) return;
  return text.slice(PI_PROJECTION.length, -"\n</summary>".length);
}

/** Verify generated text, allowing Pi's final file-list annotations and a split turn
 * whose initial section is the previous summary already accepted on this thread. */
export function confirmedSummary(raw: string, hasReceipt: (text: string) => boolean, isPrevious: (text: string) => boolean): boolean {
  if (hasReceipt(raw.trim())) return true;
  const stripped = raw.replace(/(?:\n\n<read-files>\n[^<>]*\n<\/read-files>)?(?:\n\n<modified-files>\n[^<>]*\n<\/modified-files>)?$/, "");
  if (stripped !== raw && hasReceipt(stripped.trim())) return true;
  const split = stripped.lastIndexOf(PI_SPLIT);
  if (split < 0) return false;
  const initial = stripped.slice(0, split);
  const tail = stripped.slice(split + PI_SPLIT.length).trim();
  return !!tail && hasReceipt(tail) && (initial === "No prior history." || hasReceipt(initial.trim()) || isPrevious(initial));
}
