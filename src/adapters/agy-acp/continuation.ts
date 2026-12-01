import { createHash } from "node:crypto";
import { connectionReplayScopeForThread, connectionReplayScopeOwnerKey } from "../../responses/state/connection-scope";
import type { OcxMessage, OcxParsedRequest } from "../../types";

// Only this process can mint a checkpoint. Never accept a native session id from a request.
const checkpoints = new Map<string, { id: string; expires: number; thinking: string }>();
const ttl = 15 * 60_000;
const digest = (s: string) => createHash("sha256").update(s).digest("hex");
const assistantStep = (prefix: string, answerHash: string) => digest(prefix + ":assistant:" + answerHash);
function step(prefix: string, message: OcxMessage): string {
  if (message.role === "assistant" && message.content.every(part => part.type === "text")) {
    return assistantStep(prefix, digest(message.content.map(part => part.text).join("")));
  }
  const { timestamp: _, ...body } = message;
  const content = typeof body.content === "string" ? [{ type: "text", text: body.content }] : body.content;
  return digest(prefix + JSON.stringify({ ...body, content }));
}

/** Compare the caller's complete transcript, including the exact preceding assistant answer.
 * Consuming a checkpoint synchronously keeps parallel branches off the same native session.
 * Retain hashes and opaque ids only, across short-lived adapter factory instances. */
export function nativeContinuation(parsed: OcxParsedRequest, scope: readonly unknown[]) {
  const socket = connectionReplayScopeForThread(parsed._agyAcpSocketScope, parsed._codexOwnThreadId);
  const owner = parsed._admissionPrincipalId ?? connectionReplayScopeOwnerKey(socket);
  if (!owner || !parsed._codexOwnThreadId || parsed._cursorIsolateConversation
    || (parsed.previousResponseId && !parsed._previousResponseInputExpanded)) return;
  const messages = parsed.context.messages;
  if (messages.at(-1)?.role !== "user") return;
  let prefix = digest(JSON.stringify([socket ? "socket" : "principal", owner, parsed._codexOwnThreadId, ...scope,
    parsed.modelId, parsed.options.reasoning, parsed.context.systemPrompt, parsed.context.tools, parsed.options.toolChoice]));
  // A client turn may contain several user/developer items. Never cross an intervening tool result.
  const boundary = messages.findLastIndex(m => m.role !== "user" && m.role !== "developer");
  let previous: string | undefined;
  let echoedThinking: string | undefined;
  for (const [i, m] of messages.entries()) {
    if (i === boundary && m.role === "assistant" && m.content.every(p => p.type !== "toolCall")) {
      const answer = m.content.flatMap(p => p.type === "text" ? [p.text] : []).join("");
      previous = assistantStep(prefix, digest(answer));
      const thoughts = m.content.flatMap(p => p.type === "thinking" ? [p.thinking] : []);
      if (thoughts.length) echoedThinking = digest(thoughts.join(""));
    }
    prefix = step(prefix, m);
  }
  const answer = createHash("sha256");
  const thinking = createHash("sha256");
  return {
    start: boundary + 1,
    take(): string | undefined {
      if (!previous) return;
      const entry = checkpoints.get(previous);
      if (!entry || (echoedThinking && echoedThinking !== entry.thinking)) return;
      checkpoints.delete(previous);
      return entry.expires > Date.now() ? entry.id : undefined;
    },
    thought(chunk: string) { thinking.update(chunk); },
    text(chunk: string) { answer.update(chunk); },
    commit(id: string) {
      if (id.length > 256) return;
      const key = assistantStep(prefix, answer.digest("hex"));
      checkpoints.delete(key);
      if (checkpoints.size >= 256) checkpoints.delete(checkpoints.keys().next().value!);
      checkpoints.set(key, { id, expires: Date.now() + ttl, thinking: thinking.digest("hex") });
    },
  };
}
