import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { chmodSync, closeSync, lstatSync, openSync } from "node:fs";
import { join } from "node:path";
import { assertNotRealHomeUnderTest } from "../../lib/test-home-guard";
import { hardenSecretPath, windowsSecretAclApplies } from "../../lib/windows-secret-acl";
import type { OcxMessage, OcxParsedRequest } from "../../types";

const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

function content(message: OcxMessage) {
  return typeof message.content === "string" ? [{ type: "text", text: message.content }] : message.content;
}

function transcriptDigest(messages: readonly OcxMessage[]): string {
  return digest(messages.map(message => [message.role,
    message.role === "toolResult" ? message.toolCallId : null,
    content(message).filter(part => part.type !== "thinking")]));
}

export interface SessionCursor {
  count: number;
  digest: string;
  answer: string;
  answerMayBeOmitted?: true;
  tool?: { host: string; native: string };
}

export function sessionCursor(messages: readonly OcxMessage[], answer: string, tool?: SessionCursor["tool"], answerMayBeOmitted = false): SessionCursor {
  return { count: messages.length, digest: transcriptDigest(messages), answer: digest(answer),
    ...(answerMayBeOmitted ? { answerMayBeOmitted: true } : {}), ...(tool ? { tool } : {}) };
}

/** Validate ownership outside this function; here we validate the actual append-only transcript. */
export function continuationInput(parsed: OcxParsedRequest, cursor: SessionCursor | null): OcxParsedRequest | undefined {
  if (!cursor) return parsed; // The original session was created, but no prompt was sent.
  const messages = parsed.context.messages;
  if (messages.length <= cursor.count || transcriptDigest(messages.slice(0, cursor.count)) !== cursor.digest) return;
  let start = cursor.count;
  while (messages[start]?.role === "assistant") start++;
  const output = messages.slice(cursor.count, start).flatMap(m => m.role === "assistant" ? m.content : []);
  const answer = output.map(p => p.type === "text" ? p.text : "").join("");
  const calls = output.flatMap(p => p.type === "toolCall" ? [p.id] : []);
  if (digest(answer) !== cursor.answer && !(cursor.answerMayBeOmitted && answer === "")) return;
  let tail = messages.slice(start);
  if (cursor.tool) {
    const result = tail[0];
    const followUps = tail.slice(1);
    if (calls.length !== 1 || calls[0] !== cursor.tool.host || result?.role !== "toolResult"
      || result.toolCallId !== cursor.tool.host || followUps.some(m => m.role !== "user" && m.role !== "developer")) return;
    // agy knows the ACP call ID, not the Responses ID synthesized for the host.
    tail = [{ ...result, toolCallId: cursor.tool.native }, ...followUps];
  } else if (calls.length || !tail.some(m => m.role === "user")
    || tail.some(m => m.role !== "user" && m.role !== "developer")) return;
  return { ...parsed, context: { ...parsed.context, messages: tail } };
}

export function sessionKey(parsed: OcxParsedRequest): string | undefined {
  const owner = parsed._admissionPrincipalId;
  const thread = parsed._agyAcpThreadId ?? parsed._codexOwnThreadId;
  if (owner && thread && thread.length <= 512 && !parsed._cursorIsolateConversation) return digest([owner, thread]);
}

export function newSessionLease(): string {
  return `${process.pid}:${crypto.randomUUID()}`;
}

function ownerHasExited(lease: string | null): boolean {
  const match = lease?.match(/^([1-9]\d{0,9}):[a-f0-9-]{36}$/);
  if (!match) return false;
  try { process.kill(Number(match[1]), 0); } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH";
  }
  return false;
}

/** No TTL or eviction. An unacknowledged creation/send remains uncertain across restarts. */
export function openAgySessionStore(home: string) {
  assertNotRealHomeUnderTest(home);
  const path = join(home, "agy-acp-sessions.sqlite");
  try { closeSync(openSync(path, "wx", 0o600)); } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  if (!lstatSync(path).isFile()) throw new Error("invalid ACP session store path");
  if (windowsSecretAclApplies()) {
    if (!hardenSecretPath(path, { required: true }).ok) throw new Error("private ACP session store unavailable");
  } else chmodSync(path, 0o600);
  const db = new Database(path, { create: false, readwrite: true });
  try {
    db.exec(`PRAGMA busy_timeout=1000; PRAGMA synchronous=FULL;
      CREATE TABLE IF NOT EXISTS agy_sessions (
        key TEXT PRIMARY KEY, scope TEXT NOT NULL, id TEXT, cursor TEXT, lease TEXT,
        phase TEXT NOT NULL CHECK (phase IN ('creating', 'ready', 'preparing', 'sending'))
      )`);
  } catch (error) { db.close(); throw error; }
  type Row = { scope: string; id: string | null; cursor: string | null; lease: string | null; phase: "creating" | "ready" | "preparing" | "sending" };
  const select = db.query<Row, [string]>("SELECT scope, id, cursor, phase, lease FROM agy_sessions WHERE key=?");
  return {
    close: () => db.close(),
    get(key: string) {
      const row = select.get(key);
      // Nothing can have been sent in this phase. Compare the exact lease so a
      // concurrent recovery cannot release another process's reservation.
      if (row?.phase === "preparing" && row.id && ownerHasExited(row.lease)) {
        db.run("UPDATE agy_sessions SET phase='ready', lease=NULL WHERE key=? AND phase='preparing' AND lease=?", [key, row.lease]);
        return select.get(key);
      }
      return row;
    },
    reserveCreation: (key: string, scope: string, lease: string) => db.run(
      "INSERT OR IGNORE INTO agy_sessions (key, scope, lease, phase) VALUES (?, ?, ?, 'creating')", [key, scope, lease]).changes === 1,
    bind: (key: string, lease: string, id: string) => db.run(
      "UPDATE agy_sessions SET id=?, phase='preparing' WHERE key=? AND lease=? AND phase='creating'", [id, key, lease]).changes === 1,
    prepare: (key: string, id: string, cursor: string | null, lease: string) => db.run(
      "UPDATE agy_sessions SET phase='preparing', lease=? WHERE key=? AND id=? AND phase='ready' AND cursor IS ?", [lease, key, id, cursor]).changes === 1,
    releasePreparation: (key: string, lease: string) => db.run(
      "UPDATE agy_sessions SET phase='ready', lease=NULL WHERE key=? AND lease=? AND phase='preparing'", [key, lease]),
    beginPrompt: (key: string, lease: string) => db.run(
      "UPDATE agy_sessions SET phase='sending' WHERE key=? AND lease=? AND phase='preparing'", [key, lease]).changes === 1,
    settlePrompt: (key: string, lease: string, cursor: SessionCursor) => db.run(
      "UPDATE agy_sessions SET cursor=?, phase='ready', lease=NULL WHERE key=? AND lease=? AND phase='sending'", [JSON.stringify(cursor), key, lease]).changes === 1,
  };
}

export const sessionScope = digest;
