import { Database } from "bun:sqlite";
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, closeSync, lstatSync, openSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { assertNotRealHomeUnderTest } from "../../lib/test-home-guard";
import { hardenSecretPath, windowsSecretAclApplies } from "../../lib/windows-secret-acl";
import type { OcxMessage, OcxParsedRequest } from "../../types";
import { isAgyFreshTranscript } from "./first-turn";
import { durableAgyAcpPrincipal } from "./principal";
import { confirmedSummary, plainMessageText, projectedSummary, scopedSummaryDigest } from "./compaction";

const RECENT_MESSAGE_LIMIT = 256;
const SUMMARY_ATTEMPT_TTL_MS = 5 * 60_000;
const SUMMARY_TABLE_LIMIT = 2048;

const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

function content(message: OcxMessage) {
  return typeof message.content === "string" ? [{ type: "text", text: message.content }] : message.content;
}

function transcriptDigest(messages: readonly OcxMessage[]): string {
  return digest(messages.map(message => [message.role,
    // Both states need a new digest: an old tool result cannot prove its success or failure.
    message.role === "toolResult" ? [message.toolCallId, Boolean(message.isError)] : null,
    content(message).filter(part => part.type !== "thinking")]));
}

type ToolBinding = { host: string; native: string };

export interface SessionCursor {
  count: number;
  digest: string;
  answer: string;
  recent?: string[];
  summary?: string;
  answerMayBeOmitted?: true;
  // Keep existing single-call rows readable across upgrades.
  tool?: ToolBinding | ToolBinding[];
}

export function sessionCursor(messages: readonly OcxMessage[], answer: string, tool?: SessionCursor["tool"], answerMayBeOmitted = false): SessionCursor {
  const first = messages.find(message => message.role !== "developer");
  const summary = first?.role === "user" ? projectedSummary(plainMessageText(first) ?? "") : undefined;
  return { count: messages.length, digest: transcriptDigest(messages), answer: digest(answer),
    recent: messages.slice(-RECENT_MESSAGE_LIMIT).map(message => transcriptDigest([message])),
    ...(summary ? { summary: digest(summary) } : {}),
    ...(answerMayBeOmitted ? { answerMayBeOmitted: true } : {}), ...(tool ? { tool } : {}) };
}

/** A summary receipt alone never selects or changes a conversation. Establish the existing
 * conversation's retained suffix first, including the last accepted assistant answer. */
export function compactedContinuation(parsed: OcxParsedRequest, rawCursor: string | null, secret: string, scope: string,
  hasSummary: (proof: string) => boolean): boolean {
  const body = parsed._rawBody as { background?: unknown; conversation?: unknown; previous_response_id?: unknown } | undefined;
  if (!rawCursor || parsed.previousResponseId || parsed._compactionRequest || parsed._cursorConversationId
    || parsed._cursorIsolateConversation || (body?.background !== undefined && body.background !== false)
    || body?.conversation !== undefined || body?.previous_response_id !== undefined) return false;
  const cursor = JSON.parse(rawCursor) as SessionCursor | null;
  const recent = cursor?.recent;
  if (!cursor || !recent?.length || !Array.isArray(recent) || recent.length > RECENT_MESSAGE_LIMIT
    || cursor.tool || cursor.answerMayBeOmitted || cursor.answer === digest("")) return false;
  const messages = parsed.context.messages;
  const beginning = messages.findIndex(message => message.role !== "developer");
  const projected = messages[beginning];
  const summary = projected?.role === "user" ? projectedSummary(plainMessageText(projected) ?? "") : undefined;
  if (!summary || messages.at(-1)?.role !== "user" || beginning + 2 >= messages.length) return false;
  // The newest user message is unsent. The earlier messages must end in the
  // acknowledged answer, preceded by an exact suffix of the previous input.
  let answer = "";
  let verified = false;
  for (let i = messages.length - 2; i >= beginning + 1; i--) {
    const previous = messages[i];
    if (previous?.role !== "assistant" || previous.content.some(part => part.type !== "text" && part.type !== "thinking")) break;
    answer = previous.content.map(part => part.type === "text" ? part.text : "").join("") + answer;
    const kept = messages.slice(beginning + 1, i);
    if (digest(answer) === cursor.answer && kept.length < cursor.count && kept.length <= recent.length
      && kept.every((message, n) => transcriptDigest([message]) === recent[recent.length - kept.length + n])) {
      verified = true;
      break;
    }
  }
  return verified && confirmedSummary(summary,
    part => hasSummary(scopedSummaryDigest(secret, scope, "answer", part)),
    part => digest(part) === cursor.summary);
}

/** Validate ownership outside this function; here we validate the actual append-only transcript. */
export function continuationInput(parsed: OcxParsedRequest, storedCursor: string | null): OcxParsedRequest | undefined {
  // SQL NULL marks a saved session whose first prompt has not been sent.
  if (storedCursor === null) return isAgyFreshTranscript(parsed) ? parsed : undefined;
  const cursor = JSON.parse(storedCursor) as SessionCursor | null;
  if (!cursor || !Number.isSafeInteger(cursor.count) || cursor.count < 1
    || !/^[a-f0-9]{64}$/.test(cursor.digest) || !/^[a-f0-9]{64}$/.test(cursor.answer)
    || (cursor.answerMayBeOmitted !== undefined && cursor.answerMayBeOmitted !== true)) return;
  const messages = parsed.context.messages;
  if (messages.length <= cursor.count || transcriptDigest(messages.slice(0, cursor.count)) !== cursor.digest) return;
  let start = cursor.count;
  while (messages[start]?.role === "assistant") start++;
  const output = messages.slice(cursor.count, start).flatMap(m => m.role === "assistant" ? m.content : []);
  const answer = output.map(p => p.type === "text" ? p.text : "").join("");
  const calls = output.flatMap(p => p.type === "toolCall" ? [p.id] : []);
  if (digest(answer) !== cursor.answer && !(cursor.answerMayBeOmitted && answer === "")) return;
  let tail = messages.slice(start);
  if (cursor.tool !== undefined) {
    const bindings = Array.isArray(cursor.tool) ? cursor.tool : [cursor.tool];
    if (!bindings.length || calls.length !== bindings.length) return;
    const nativeIds = new Map<string, string>();
    for (const [index, binding] of bindings.entries()) {
      if (typeof binding?.host !== "string" || !binding.host.trim() || calls[index] !== binding.host
        || typeof binding.native !== "string" || !binding.native.trim()) return;
      nativeIds.set(binding.host, binding.native);
    }
    if (nativeIds.size !== bindings.length || new Set(nativeIds.values()).size !== bindings.length) return;
    // Results may complete out of order. Consume each host ID exactly once before resuming agy.
    for (let i = 0; i < bindings.length; i++) {
      const result = tail[i];
      if (result?.role !== "toolResult") return;
      const native = nativeIds.get(result.toolCallId);
      if (!native) return;
      nativeIds.delete(result.toolCallId);
      tail[i] = { ...result, toolCallId: native };
    }
    if (tail.slice(bindings.length).some(m => m.role !== "user" && m.role !== "developer")) return;
  } else if (calls.length || !tail.some(m => m.role === "user")
    || tail.some(m => m.role !== "user" && m.role !== "developer")) return;
  return { ...parsed, context: { ...parsed.context, messages: tail } };
}

/** Resume can correlate a pending tool or accept an omitted refusal. Neither is a
 * sufficient proof for rebuilding: only an exact, acknowledged text turn may seed this import. */
export function canRebuildAgyHistory(input: OcxParsedRequest, storedCursor: string | null): boolean {
  if (!storedCursor || input.context.messages.length !== 1 || input.context.messages[0]?.role !== "user") return false;
  // The caller has already validated this cursor and the preceding transcript with continuationInput.
  const cursor = JSON.parse(storedCursor) as SessionCursor;
  return !cursor.tool && !cursor.answerMayBeOmitted && cursor.answer !== digest("");
}

export function agyAcpThreadId(parsed: OcxParsedRequest): string | undefined {
  // Ingress deliberately stamps undefined for ambiguous or inadmissible threads.
  const thread = Object.hasOwn(parsed, "_agyAcpThreadId") ? parsed._agyAcpThreadId : parsed._codexOwnThreadId;
  if (thread && thread.length <= 512) return thread;
}

export function sessionKey(parsed: OcxParsedRequest, principalSecret: string): string | undefined {
  const owner = durableAgyAcpPrincipal(principalSecret, parsed._agyAcpPrincipalSeed);
  const thread = agyAcpThreadId(parsed);
  if (owner && thread && !parsed._cursorIsolateConversation) return digest([owner, thread]);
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
  // An empty, lease-specific marker survives SQLite writer contention without blocking healthy preparations.
  const quarantineMarker = (lease: string) => `${path}.quarantine-${digest(lease)}`;
  function clearQuarantineMarker(lease: string): void {
    try { unlinkSync(quarantineMarker(lease)); } catch { /* the guarded SQLite transition is durable */ }
  }
  try { closeSync(openSync(path, "wx", 0o600)); } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  if (!lstatSync(path).isFile()) throw new Error("invalid ACP session store path");
  if (windowsSecretAclApplies()) {
    if (!hardenSecretPath(path, { required: true }).ok) throw new Error("private ACP session store unavailable");
  } else chmodSync(path, 0o600);
  const db = new Database(path, { create: false, readwrite: true });
  let principalSecret: string;
  try {
    db.exec(`PRAGMA busy_timeout=1000; PRAGMA synchronous=FULL;
      CREATE TABLE IF NOT EXISTS agy_sessions (
        key TEXT PRIMARY KEY, scope TEXT NOT NULL, id TEXT, cursor TEXT, lease TEXT,
        phase TEXT NOT NULL CHECK (phase IN ('creating', 'ready', 'preparing', 'sending'))
      );
      CREATE TABLE IF NOT EXISTS agy_meta (
        id INTEGER PRIMARY KEY CHECK (id = 1), secret TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS agy_summary_receipts (proof TEXT PRIMARY KEY, expires INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS agy_summary_attempts (proof TEXT PRIMARY KEY, expires INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS agy_rotations (
        key TEXT NOT NULL, previous_id TEXT NOT NULL, cursor_hash TEXT NOT NULL, lease TEXT NOT NULL, candidate_id TEXT,
        PRIMARY KEY (key, previous_id, cursor_hash)
      )`);
    const selectSecret = db.query<{ secret: string }, [number]>("SELECT secret FROM agy_meta WHERE id=1");
    if (!selectSecret.get(1)) db.run("INSERT OR IGNORE INTO agy_meta (id, secret) VALUES (1, ?)", [randomBytes(32).toString("hex")]);
    const secretRow = selectSecret.get(1);
    if (!secretRow || !/^[a-f0-9]{64}$/.test(secretRow.secret)) throw new Error("invalid ACP principal secret");
    principalSecret = secretRow.secret;
  } catch (error) { db.close(); throw error; }
  type Row = { scope: string; id: string | null; cursor: string | null; lease: string | null; phase: "creating" | "ready" | "preparing" | "sending" };
  const select = db.query<Row, [string]>("SELECT scope, id, cursor, phase, lease FROM agy_sessions WHERE key=?");
  const selectReceipt = db.query<{ proof: string }, [string]>("SELECT proof FROM agy_summary_receipts WHERE proof=?");
  const reserveSummary = db.transaction((proof: string, now: number) => {
    db.run("DELETE FROM agy_summary_attempts WHERE expires<=?", [now]);
    const count = db.query<{ n: number }, []>("SELECT count(*) AS n FROM agy_summary_attempts").get();
    if (!count || count.n >= SUMMARY_TABLE_LIMIT) return false;
    return db.run("INSERT OR IGNORE INTO agy_summary_attempts VALUES (?, ?)", [proof, now + SUMMARY_ATTEMPT_TTL_MS]).changes === 1;
  });
  const recordSummary = db.transaction((proof: string, now: number) => {
    // Keep the existing column for database compatibility. Its timestamp now sorts
    // receipts for bounded eviction; a completed summary is not a request lease.
    db.run("INSERT OR REPLACE INTO agy_summary_receipts VALUES (?, ?)", [proof, now]);
    db.run("DELETE FROM agy_summary_receipts WHERE proof IN (SELECT proof FROM agy_summary_receipts ORDER BY expires DESC LIMIT -1 OFFSET ?)", [SUMMARY_TABLE_LIMIT]);
  });
  const settleRotation = db.transaction((key: string, lease: string, oldId: string, newId: string, cursor: SessionCursor, fromPhase: "preparing" | "sending") => {
    if (db.run(`UPDATE agy_sessions SET id=?, cursor=?, phase='ready', lease=NULL
      WHERE key=? AND lease=? AND id=? AND phase=? AND EXISTS
        (SELECT 1 FROM agy_rotations WHERE key=? AND previous_id=? AND lease=? AND candidate_id=?)`,
    [newId, JSON.stringify(cursor), key, lease, oldId, fromPhase, key, oldId, lease, newId]).changes !== 1) return false;
    db.run("DELETE FROM agy_rotations WHERE key=? AND previous_id=?", [key, oldId]);
    return true;
  });
  return {
    close: () => db.close(),
    principalSecret,
    markQuarantine(lease: string) {
      closeSync(openSync(quarantineMarker(lease), "wx", 0o600));
    },
    clearQuarantineMarker,
    get(key: string) {
      const row = select.get(key);
      // Nothing can have been sent in this phase. Compare the exact lease so a
      // concurrent recovery cannot release another process's reservation.
      if (row?.phase === "preparing" && row.id && row.lease && ownerHasExited(row.lease)) {
        if (lstatSync(quarantineMarker(row.lease), { throwIfNoEntry: false })) {
          if (db.run("UPDATE agy_sessions SET phase='sending' WHERE key=? AND phase='preparing' AND lease=?", [key, row.lease]).changes === 1) {
            clearQuarantineMarker(row.lease);
          }
        } else {
          db.run("UPDATE agy_sessions SET phase='ready', lease=NULL WHERE key=? AND phase='preparing' AND lease=?", [key, row.lease]);
        }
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
    reserveSummary: (proof: string) => reserveSummary.immediate(proof, Date.now()),
    recordSummary: (proof: string) => recordSummary.immediate(proof, Date.now()),
    hasSummary: (proof: string) => !!selectReceipt.get(proof),
    reserveRotation: (key: string, oldId: string, cursor: string, lease: string) => db.run(
      `INSERT OR IGNORE INTO agy_rotations (key, previous_id, cursor_hash, lease) SELECT key, id, ?, ? FROM agy_sessions
      WHERE key=? AND id=? AND lease=? AND cursor=? AND phase='preparing'`, [digest(cursor), lease, key, oldId, lease, cursor]).changes === 1,
    bindRotation: (key: string, oldId: string, lease: string, id: string) => db.run(
      "UPDATE agy_rotations SET candidate_id=? WHERE key=? AND previous_id=? AND lease=? AND candidate_id IS NULL",
      [id, key, oldId, lease]).changes === 1,
    // An acknowledged candidate with a still-preparing rebuild never received a prompt.
    // Keep ambiguous creations and all candidates that have started sending.
    releaseUnusedRebuild: (key: string, oldId: string, lease: string) => db.run(
      `DELETE FROM agy_rotations WHERE key=? AND previous_id=? AND lease=? AND candidate_id IS NOT NULL
        AND EXISTS (SELECT 1 FROM agy_sessions WHERE key=? AND id=? AND lease=? AND phase='preparing')`,
      [key, oldId, lease, key, oldId, lease]),
    settleRotation: (key: string, lease: string, oldId: string, id: string, cursor: SessionCursor, fromPhase: "preparing" | "sending" = "preparing") =>
      settleRotation.immediate(key, lease, oldId, id, cursor, fromPhase),
  };
}

export const sessionScope = digest;
