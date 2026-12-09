import { createHash } from "node:crypto";
import type { OcxParsedRequest } from "../../types";
import { confirmedSummary, isolatedSummaryInput, PI_SUMMARY_INSTRUCTION, PI_SUMMARY_MESSAGE } from "../agy-acp/compaction";
import { assertMuseTurnFits, museCurrentWithHistoricalImages, museRecord, planMuseArchive, projectMuseHistory, type MusePart } from "./history";
import { isMuseSessionId, museUuid7, newMuseLease, type MuseOwner, type MuseStore } from "./session-store";

export type MuseTurnResult = { sessionId: string; turnId: string; terminal: "completed" | "failed" | "cancelled"; answer: string };

/** Internal transport seam. A driver must enforce tool isolation and physical-send admission
 * before it is supplied here. A stock `muse serve` cannot currently be such a driver. */
export interface MuseTurnHost {
  start(sessionId: string, commandId: string): Promise<{ sessionId: string }>;
  resume(sessionId: string, commandId: string): Promise<{ sessionId: string; lastCompletedTurnId?: string } | { missingSessionId: string }>;
  run(request: { sessionId: string; commandId: string; input: readonly MusePart[]; mode: "archive" | "summary" | "current" }): Promise<MuseTurnResult>;
  /** Read-only recovery. It must never submit or resume native work. */
  readCompleted?(sessionId: string, commandId: string): Promise<MuseTurnResult | undefined>;
}

type Cursor = { input: string[]; answer: string; lastTurnId: string; checkpoint?: string };
export class MuseTurnError extends Error {
  constructor(readonly code: "muse_cli_conflict" | "muse_cli_protocol" | "muse_cli_unconfirmed" | "muse_cli_archive_failed") { super(code); }
}
const conflict = () => new MuseTurnError("muse_cli_conflict");
const protocol = () => new MuseTurnError("muse_cli_protocol");
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const hashes = (input: readonly unknown[]): string[] => input.flatMap(raw => {
  const item = museRecord(raw);
  // Pi can change delivery metadata (item IDs, status) without changing the actual conversation.
  if (item?.type === "reasoning") return [];
  if ((item?.type ?? "message") === "message") {
    const content = typeof item?.content === "string" ? [{ type: "text", text: item.content }]
      : Array.isArray(item?.content) ? item.content.map(rawPart => {
        const part = museRecord(rawPart);
        return ["input_text", "output_text", "text"].includes(String(part?.type)) ? { type: "text", text: part?.text } : part;
      }) : item?.content;
    return [digest([item?.role, item?.phase, content])];
  }
  return [digest(item)];
});
const same = (left: readonly string[], right: readonly string[]) => left.length === right.length && left.every((v, i) => v === right[i]);
const plain = (item: unknown, role: "user" | "assistant"): string | undefined => {
  const value = museRecord(item);
  if (value?.role !== role || (value.type ?? "message") !== "message") return;
  if (typeof value.content === "string") return value.content;
  if (!Array.isArray(value.content) || !value.content.length) return;
  const parts = value.content.map(museRecord);
  if (parts.every(part => typeof part?.text === "string" && (part.type === "text" || part.type === (role === "user" ? "input_text" : "output_text")))) {
    return parts.map(part => part!.text).join("");
  }
};
const checkpoint = (raw: unknown): string | undefined => {
  const value = plain(raw, "user");
  const prefix = `${PI_SUMMARY_MESSAGE}\n\n<summary>\n`;
  const end = "\n</summary>";
  if (value?.startsWith(prefix) && value.endsWith(end)) return value.slice(prefix.length, -end.length);
};

function verifiedContinuation(cursor: Cursor, input: readonly unknown[], receipt: (summary: string) => boolean): "append" | "compact" | undefined {
  const previous = input.filter(item => museRecord(item)?.type !== "reasoning").slice(0, -1);
  // The answer may arrive in several consecutive text-only assistant items.
  let answer = "";
  for (let index = previous.length - 1; index >= 0; index--) {
    const part = plain(previous[index], "assistant");
    if (part === undefined) break;
    answer = part + answer;
    if (digest(answer) !== cursor.answer) continue;
    const prefix = previous.slice(0, index);
    if (same(hashes(prefix), cursor.input)) return "append";
    const checkpointIndex = prefix.findIndex(item => !["system", "developer"].includes(String(museRecord(item)?.role)));
    const summary = checkpoint(prefix[checkpointIndex]);
    if (!summary?.trim()) continue;
    const kept = hashes(prefix.slice(checkpointIndex + 1));
    if (kept.length < cursor.input.length && same(kept, cursor.input.slice(cursor.input.length - kept.length))
      && confirmedSummary(summary, receipt, previousSummary => digest(previousSummary) === cursor.checkpoint)) return "compact";
  }
}

function confirmedAnswer(outcome: MuseTurnResult | undefined, sessionId: string, commandId: string) {
  if (!outcome || outcome.sessionId !== sessionId || outcome.turnId !== commandId || outcome.terminal !== "completed" || !outcome.answer.trim()) {
    throw new MuseTurnError("muse_cli_unconfirmed");
  }
  return outcome.answer;
}

async function runConfirmed(host: MuseTurnHost, sessionId: string, commandId: string, input: readonly MusePart[], mode: "archive" | "summary" | "current") {
  return confirmedAnswer(await host.run({ sessionId, commandId, input, mode }), sessionId, commandId);
}

/** Orchestrates text completion and verified history transfer. No production provider uses this seam yet. */
export async function runMuseConversation(store: MuseStore, host: MuseTurnHost, owner: MuseOwner, input: readonly unknown[], frameLimit?: number): Promise<string> {
  const key = store.key(owner);
  if (!key) throw conflict();
  // Validate before opening any session, even when the old native session will resume.
  const projected = projectMuseHistory(input);
  const current = museCurrentWithHistoricalImages(projected.archive, projected.current);
  assertMuseTurnFits(current, frameLimit);
  const firstUser = input.find(raw => museRecord(raw)?.role === "user");
  const summary = checkpoint(firstUser);
  const inputHashes = hashes(input);
  const lease = newMuseLease();
  const cursorFor = (answer: string, lastTurnId: string) => JSON.stringify({ input: inputHashes, answer: digest(answer), lastTurnId,
    ...(summary ? { checkpoint: digest(summary) } : {}) } satisfies Cursor);
  const payloadFor = (sessionId: string, input: readonly MusePart[], mode: "archive" | "current") => ({ sessionId, input, transcript: inputHashes, mode });
  const binding = store.take(key, lease);
  if (!binding) {
    const prior = store.read(key);
    const id = prior?.candidate, command = prior?.command;
    if (!host.readCompleted || !isMuseSessionId(id) || !isMuseSessionId(command)
      || !store.takeRecovery(key, lease, id, command, payloadFor(id, current, "current"))) throw conflict();
    try {
      const answer = confirmedAnswer(await host.readCompleted(id, command), id, command);
      if (!store.settle(key, lease, command, cursorFor(answer, command))) throw conflict();
      return answer;
    } finally { store.parkUncertain(key, lease, command); }
  }
  let lastCommand: string | null = null;
  try {
    if ((binding.cursor === null) !== (binding.session === null)) throw protocol();
    let sessionId = binding.session;
    let archives = !sessionId;
    if (binding.cursor && sessionId) {
      const cursorText = binding.cursor;
      const cursor = JSON.parse(cursorText) as Cursor;
      const continuation = verifiedContinuation(cursor, input, value => store.hasSummary(key, cursorText, value));
      if (!continuation || !isMuseSessionId(sessionId) || !isMuseSessionId(cursor.lastTurnId)) throw conflict();
      if (continuation === "compact") { sessionId = null; archives = true; }
      else {
        const loaded = await host.resume(sessionId, museUuid7());
        if ("missingSessionId" in loaded) {
          if (loaded.missingSessionId !== sessionId) throw protocol();
          sessionId = null;
          archives = true;
        } else if (loaded.sessionId !== sessionId) throw protocol();
        else if (loaded.lastCompletedTurnId !== cursor.lastTurnId) throw conflict();
      }
    }
    const plan = archives ? planMuseArchive(projected.archive, frameLimit) : [];
    if (!sessionId) {
      sessionId = museUuid7();
      const result = await host.start(sessionId, museUuid7());
      if (result.sessionId !== sessionId) throw protocol();
    }
    if (!store.stage(key, lease, sessionId)) throw conflict();
    const send = (parts: readonly MusePart[], mode: "archive" | "current") => {
      const command = museUuid7();
      if (!store.dispatch(key, lease, lastCommand, command, payloadFor(sessionId, parts, mode))) throw conflict();
      lastCommand = command;
      return runConfirmed(host, sessionId, command, parts, mode);
    };
    for (const part of plan) {
      if ((await send(part.input, "archive")).trim() !== part.ack) throw new MuseTurnError("muse_cli_archive_failed");
    }
    const answer = await send(current, "current");
    if (!lastCommand || !store.settle(key, lease, lastCommand, cursorFor(answer, lastCommand))) throw conflict();
    return answer;
  } finally {
    if (lastCommand) store.parkUncertain(key, lease, lastCommand);
    else store.releaseUnsent(key, lease);
  }
}

/** Recognize Pi's standalone format; a free-text prompt cannot create a rotation receipt. */
export async function runMusePiSummary(store: MuseStore, host: MuseTurnHost, owner: MuseOwner, parsed: OcxParsedRequest, frameLimit?: number): Promise<string> {
  const key = store.key(owner);
  const prompt = isolatedSummaryInput(parsed);
  if (!key || !prompt) throw conflict();
  const before = store.read(key);
  if (before?.lease || store.summaryInFlight(key, before?.cursor ?? null, prompt)) throw conflict();
  const cursor = before?.cursor ?? null;
  const input: MusePart[] = [{ type: "text", text: `${PI_SUMMARY_INSTRUCTION}\n\nDo not continue the conversation. Only output the structured summary.\n\n${prompt}` }];
  assertMuseTurnFits(input, frameLimit);
  const id = museUuid7();
  if ((await host.start(id, museUuid7())).sessionId !== id) throw protocol();
  const command = museUuid7();
  if (!store.dispatchSummary(key, cursor, prompt, id, command)) throw conflict();
  const summary = (await runConfirmed(host, id, command, input, "summary")).trim();
  if (!store.settleSummary(key, cursor, prompt, id, command, summary)) throw conflict();
  return summary;
}
