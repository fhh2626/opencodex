import type { OcxParsedRequest } from "../../types";
import { PI_SUMMARY_INSTRUCTION, PI_SUMMARY_MESSAGE } from "./compaction";

const object = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;

const historyField = /(?:previous|conversation|cursor|compact|summari|background|replay|retry|fallback|history|resume|continuation)/i;

function wireText(value: unknown): string {
  return typeof value === "string" ? value
    : Array.isArray(value) ? value.map(part => object(part)?.text).filter(text => typeof text === "string").join("\n") : "";
}
const ordinaryMetadata = (value: unknown): boolean => {
  const fields = object(value);
  return !!fields && Object.entries(fields).every(([key, entry]) => {
    if (historyField.test(key)) return key === "background" && entry === false;
    if (key === "request_kind") return entry === "turn";
    if (key === "thread_source") return entry === "user";
    if (key === "x-codex-turn-metadata" && typeof entry === "string") {
      try { return ordinaryMetadata(JSON.parse(entry)); } catch { return false; }
    }
    return !entry || typeof entry !== "object" || ordinaryMetadata(entry);
  });
};

/** Preserve negative provenance before a protocol bridge strips fields or headers. */
export function isAgyOrdinaryProvenance(value: unknown, headers: Headers): value is Record<string, unknown> {
  const body = object(value);
  if (!body || Object.entries(body).some(([key, entry]) => historyField.test(key) && !(key === "background" && entry === false))) return false;
  for (const key of ["metadata", "client_metadata"]) {
    if (Object.hasOwn(body, key) && !ordinaryMetadata(body[key])) return false;
  }
  return isAgyOrdinaryWireHeaders(headers);
}

export function isAgyOrdinaryWireTurn(value: unknown, headers: Headers): value is Record<string, unknown> {
  const identities = new Set(["thread-id", "session-id", "session_id"].map(key => headers.get(key)?.trim()).filter(Boolean));
  // Cache keys alone are not conversation identities. Inspect before headers are filtered.
  return identities.size === 1 && isAgyOrdinaryProvenance(value, headers);
}

/** Inspect wire input before decoders can discard opaque or historical items. */
export function isAgyFirstTurnBody(value: unknown, headers: Headers): boolean {
  if (!isAgyOrdinaryWireTurn(value, headers)) return false;
  const body = value;
  // Pi uses an ordinary Responses envelope for summarization. Its normal request
  // has no thread header, but a manually configured header can survive that path.
  if (wireText(body.instructions).trimStart().startsWith(PI_SUMMARY_INSTRUCTION)) return false;
  if (typeof body.input === "string") return !!body.input.trim() && !body.input.trimStart().startsWith(PI_SUMMARY_MESSAGE);
  if (!Array.isArray(body.input)) return false;
  let users = 0;
  for (const value of body.input) {
    const item = object(value);
    if (!item || (item.type !== undefined && item.type !== "message") || Object.keys(item).some(key => key !== "role" && key !== "type" && key !== "content")) return false;
    if (typeof item.content !== "string" && (!Array.isArray(item.content) || item.content.length === 0
      || item.content.some(value => {
        const part = object(value);
        return !part || (part.type !== "input_text" && part.type !== "input_image");
      }))) return false;
    const text = wireText(item.content).trimStart();
    if (item.role === "user") {
      if (text.startsWith(PI_SUMMARY_MESSAGE)) return false;
      users++;
    } else if (users || (item.role !== "system" && item.role !== "developer")
      || text.startsWith(PI_SUMMARY_INSTRUCTION)) return false;
  }
  return users === 1;
}

export function isAgyOrdinaryWireHeaders(headers: Headers): boolean {
  for (const [key, value] of headers) {
    // The OpenAI SDK sends this header even on its initial attempt.
    if (key === "x-stainless-retry-count" && value === "0") continue;
    if (/^(?:x-|.*idempotency)/.test(key) && (historyField.test(key) || key.includes("idempotency"))) return false;
    if (key === "x-codex-turn-metadata" && !ordinaryMetadata({ [key]: value })) return false;
  }
  return true;
}

const firstTurns = new WeakSet<OcxParsedRequest>();
export function admitAgyFirstTurn(parsed: OcxParsedRequest): void { firstTurns.add(parsed); }
export function takeAgyFirstTurn(parsed: OcxParsedRequest): boolean {
  return firstTurns.delete(parsed) && isAgyFreshTranscript(parsed);
}

export function isAgyFreshTranscript(parsed: OcxParsedRequest): boolean {
  return !parsed.previousResponseId && !parsed._cursorConversationId
    && !parsed._cursorIsolateConversation && !parsed._compactionRequest
    && parsed.context.messages.at(-1)?.role === "user"
    && parsed.context.messages.slice(0, -1).every(message => message.role === "developer");
}
