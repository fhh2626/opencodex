import { MSP_FRAME_BYTES, museRecord } from "./history";
import { isMuseSessionId } from "./session-store";
import type { MuseTurnHost, MuseTurnResult } from "./turn";

export interface MuseMspWire {
  stdout: ReadableStream<Uint8Array>;
  write(line: string): void | Promise<void>;
}
type Json = Record<string, unknown>;
type Reply = { result?: Json; error?: Json };
type Rpc = { id: number; resolve: (reply: Reply) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> };
type Turn = { sessionId: string; commandId: string; items: Map<string, string>; bytes: number; result?: MuseTurnResult;
  admission?: "started" | "queued"; launchObserved?: true; reclaimed?: true; terminalCursor?: string; verifying?: true;
  resolve: (result: MuseTurnResult) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> };
export class MuseMspError extends Error {
  constructor(readonly code: "muse_msp_bad_protocol" | "muse_msp_disconnected" | "muse_msp_deadline" | "muse_msp_rejected" | "muse_msp_policy_unverified") { super(code); }
}
const bad = () => new MuseMspError("muse_msp_bad_protocol");
// These are observable native actions, not permission requests. Detection is a
// backstop only; the wire owner still has to prevent the effects in advance.
const nativeActionKinds = new Set<unknown>(["toolCall", "userShell", "subagent", "workflow", "reminderChild", "hookRun", "sideChat", "webSearch"]);

interface Options {
  model: string;
  workspace: string;
  signal?: AbortSignal;
  rpcMs?: number;
  turnMs?: number;
  /** The wire owner must independently enforce this policy before the CLI can send inference.
   * The handshake cannot certify HTTP send control or disable automatic retries. */
  verifyPolicy(open: { session: Readonly<Json>; result: Readonly<Json> }): boolean;
}

/** Strict private stdio MSP, with no executable discovery, credential access or provider registration. */
export function connectMuseMsp(wire: MuseMspWire, options: Options): MuseTurnHost & { close(): void } {
  const reader = wire.stdout.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let sequence = 0;
  let rpc: Rpc | undefined;
  let turn: Turn | undefined;
  let closed: Error | undefined;
  let sessionId: string | undefined;
  let opening: string | undefined;
  let initialized: Promise<void> | undefined;
  const abort = () => stop(new MuseMspError("muse_msp_disconnected"));
  const stop = (error: Error) => {
    if (closed) return;
    closed = error;
    options.signal?.removeEventListener("abort", abort);
    if (rpc) { clearTimeout(rpc.timer); rpc.reject(error); rpc = undefined; }
    if (turn) { clearTimeout(turn.timer); turn.reject(error); turn = undefined; }
    void reader.cancel().catch(() => {});
  };
  const send = async (frame: Json) => {
    if (closed) throw closed;
    const line = JSON.stringify(frame);
    if (Buffer.byteLength(line) > MSP_FRAME_BYTES) throw bad();
    await wire.write(line + "\n");
  };
  const request = (method: string, params: Json): Promise<Reply> => {
    if (closed || rpc) return Promise.reject(closed ?? bad());
    const id = ++sequence;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => stop(new MuseMspError("muse_msp_deadline")), options.rpcMs ?? 12_000);
      rpc = { id, resolve, reject, timer };
      void send({ jsonrpc: "2.0", id, method, params }).catch(() => stop(new MuseMspError("muse_msp_disconnected")));
    });
  };
  const verifyCompletedView = async (active: Turn) => {
    const seen = new Set<string>();
    const expected = [...active.items.entries()].reverse();
    let cursor = active.terminalCursor;
    let index = 0;
    for (let page = 0; cursor && page < 16; page++) {
      if (seen.has(cursor)) throw bad();
      seen.add(cursor);
      const { result } = await request("view/page", { sessionId: active.sessionId, cursor, direction: "backward", limit: 256 });
      if (closed) throw closed;
      if (!Array.isArray(result?.events) || result.events.length > 256 || !result.events.length) throw bad();
      for (let i = result.events.length - 1; i >= 0; i--) {
        const event = museRecord(result.events[i]);
        const params = museRecord(event?.params);
        if (params?.sessionId !== active.sessionId) throw bad();
        const item = museRecord(params.item);
        if ((params.turnId ?? item?.turnId) !== active.commandId) continue;
        if (nativeActionKinds.has(item?.kind)) throw new MuseMspError("muse_msp_policy_unverified");
        if (event?.method === "item/completed" && item?.kind === "agentMessage") {
          const entry = expected[index++];
          if (!entry || item.itemId !== entry[0] || item.text !== entry[1] || item.status !== "completed" || item.truncated === true) throw bad();
        } else if (event?.method === "turn/started") {
          if (params.commandId !== active.commandId || index !== expected.length) throw bad();
          return;
        }
      }
      cursor = typeof result.nextCursor === "string" ? result.nextCursor : undefined;
    }
    throw bad();
  };
  const settle = (active: Turn, result: MuseTurnResult) => {
    if (turn !== active) return;
    turn = undefined;
    clearTimeout(active.timer);
    active.resolve(result);
  };
  const finish = (active: Turn) => {
    const result = active.result;
    if (!active.admission || !result || turn !== active || active.verifying) return;
    if (active.reclaimed && active.admission !== "queued") throw bad();
    if (result.terminal !== "completed") return settle(active, result);
    if (!active.terminalCursor || (active.admission === "queued" && !active.launchObserved)) throw bad();
    // A delayed gap notification can follow the terminal. Corroborate the live answer against the
    // contiguous durable range, not against notification ordering or the whole conversation.
    active.verifying = true;
    void verifyCompletedView(active).then(() => settle(active, result)).catch(error => stop(error instanceof MuseMspError ? error : bad()));
  };
  const receive = (value: unknown) => {
    const frame = museRecord(value);
    if (!frame || frame.jsonrpc !== "2.0") throw bad();
    if (typeof frame.method !== "string") {
      if (!rpc || frame.id !== rpc.id) throw bad();
      const result = museRecord(frame.result), error = museRecord(frame.error);
      if (!!result === !!error) throw bad();
      const next = rpc;
      rpc = undefined;
      clearTimeout(next.timer);
      next.resolve({ result, error });
      return;
    }
    // No server requests are authorized by this text-only driver, even if a host asks.
    if (frame.id !== undefined) throw new MuseMspError("muse_msp_policy_unverified");
    const active = turn;
    const params = museRecord(frame.params);
    const selected = sessionId ?? opening;
    if (frame.method === "account/changed" || (selected && params?.sessionId === selected && (
      frame.method === "session/modelRouteUnserved" || frame.method === "session/permissionProfileChanged"
      || (frame.method === "session/modelChanged" && (params.modelId !== options.model || params.providerId !== "meta"))
      || (frame.method === "session/approvalModeChanged" && params.mode !== "denyUnmatched")
    ))) throw new MuseMspError("muse_msp_policy_unverified");
    if (selected && params?.sessionId === selected && (frame.method === "view/gap"
      || (frame.method === "session/viewHealthChanged" && params.health !== "healthy"))) throw bad();
    if (!active || params?.sessionId !== active.sessionId) return;
    const item = museRecord(params.item);
    if ((params.turnId ?? item?.turnId) !== active.commandId) return;
    if (nativeActionKinds.has(item?.kind)) throw new MuseMspError("muse_msp_policy_unverified");
    if (frame.method === "turn/started") {
      if (params.commandId !== active.commandId || active.result) throw bad();
      active.launchObserved = true;
    } else if (frame.method === "item/completed" && item?.kind === "agentMessage") {
      if (active.result || typeof item.itemId !== "string" || !item.itemId || item.itemId.length > 256
        || typeof item.text !== "string" || item.status !== "completed" || item.truncated === true) throw bad();
      const previous = active.items.get(item.itemId);
      if (previous !== undefined) { if (previous !== item.text) throw bad(); return; }
      active.bytes += Buffer.byteLength(item.text);
      if (active.bytes > MSP_FRAME_BYTES || active.items.size >= 1024) throw bad();
      active.items.set(item.itemId, item.text);
    } else if (frame.method === "turn/unqueued") {
      if (params.commandId !== active.commandId || active.result || active.launchObserved || active.items.size) throw bad();
      active.reclaimed = true;
      active.result = { sessionId: active.sessionId, turnId: active.commandId, terminal: "cancelled", answer: "" };
    } else if (frame.method === "turn/completed") {
      const terminal = params.terminal;
      if (active.result || (terminal !== "completed" && terminal !== "failed" && terminal !== "cancelled")) throw bad();
      if (typeof params.viewCursor === "string" && params.viewCursor.length <= 1024) active.terminalCursor = params.viewCursor;
      active.result = { sessionId: active.sessionId, turnId: active.commandId, terminal, answer: [...active.items.values()].join("") };
    }
  };
  options.signal?.addEventListener("abort", abort, { once: true });
  if (options.signal?.aborted) abort();
  void (async () => {
    let fragments: Uint8Array[] = [], size = 0;
    try {
      while (!closed) {
        const read = await reader.read();
        if (read.done) break;
        const chunk = read.value;
        for (let offset = 0; offset < chunk.length && !closed;) {
          const end = chunk.indexOf(10, offset);
          const part = chunk.subarray(offset, end < 0 ? chunk.length : end);
          offset = end < 0 ? chunk.length : end + 1;
          size += part.byteLength;
          if (size > MSP_FRAME_BYTES) throw bad();
          if (part.length) fragments.push(part);
          if (end >= 0) {
            receive(JSON.parse(decoder.decode(Buffer.concat(fragments, size))));
            fragments = []; size = 0;
          } else if (fragments.length >= 64) fragments = [Buffer.concat(fragments, size)];
        }
        if (turn) finish(turn);
      }
      stop(new MuseMspError("muse_msp_disconnected"));
    } catch (error) { stop(error instanceof MuseMspError ? error : bad()); }
    finally { reader.releaseLock(); }
  })();
  const init = () => initialized ??= (async () => {
    const reply = await request("initialize", { clientInfo: { name: "opencodex", version: "1" }, capabilities: { experimentalApi: true, userInputDialogs: false } });
    if (reply.result?.sessionDurability !== "durable") throw new MuseMspError("muse_msp_policy_unverified");
    await send({ jsonrpc: "2.0", method: "initialized", params: {} });
  })();
  const open = async (method: "session/start" | "session/resume", id: string, commandId: string) => {
    if (turn || opening || sessionId || !isMuseSessionId(id) || !isMuseSessionId(commandId)) throw bad();
    opening = id;
    try {
      await init();
      const params = method === "session/start" ? { workspaceRoot: options.workspace, approvalMode: "denyUnmatched", providerId: "meta", modelId: options.model }
        : { excludeItems: true, autoRecover: false };
      const reply = await request(method, { ...params, sessionId: id, commandId });
      if (closed) throw closed;
      if (method === "session/resume" && reply.error?.code === -32020
        && reply.error.message === `session ${id} not found`) return { missingSessionId: id } as const;
      if (reply.error) throw new MuseMspError("muse_msp_rejected");
      const result = reply.result!;
      const session = museRecord(result.session);
      if (session?.sessionId !== id || session.providerId !== "meta" || session.modelId !== options.model || session.activeTurnId !== null
        || (method === "session/resume" && (!Array.isArray(result.pendingRequests) || result.pendingRequests.length > 0))) throw bad();
      if (!options.verifyPolicy({ session, result })) throw new MuseMspError("muse_msp_policy_unverified");
      sessionId = id;
      const lastTurn = museRecord(result.lastTurn);
      const lastCompletedTurnId = lastTurn?.terminal === "completed" && isMuseSessionId(lastTurn.turnId) ? lastTurn.turnId : undefined;
      return { sessionId, lastCompletedTurnId };
    } catch (error) {
      stop(error instanceof MuseMspError ? error : bad());
      throw closed;
    } finally { opening = undefined; }
  };
  return {
    close: abort,
    async start(id, command) {
      const result = await open("session/start", id, command);
      if (result.sessionId !== id) throw bad();
      return { sessionId: id };
    },
    resume: (id, command) => open("session/resume", id, command),
    async readCompleted(id, command) {
      if (turn || opening || sessionId || !isMuseSessionId(id) || !isMuseSessionId(command)) throw bad();
      opening = id;
      try {
        await init();
        const { result } = await request("session/read", { sessionId: id, excludeItems: false });
        if (closed) throw closed;
        const session = museRecord(result?.session);
        const lastTurn = museRecord(result?.lastTurn);
        const history = museRecord(result?.history);
        if (!result || session?.sessionId !== id || session.providerId !== "meta" || session.modelId !== options.model
          || session.activeTurnId !== null || result.modelTurnRunning === true || !Array.isArray(result.pendingRequests) || result.pendingRequests.length
          || lastTurn?.turnId !== command || lastTurn.terminal !== "completed" || history?.mode !== "inline" || !Array.isArray(history.items)
          || !options.verifyPolicy({ session, result })) return;
        const answers = new Map<string, string>();
        let acceptedInput = false;
        for (const raw of history.items) {
          const item = museRecord(raw);
          if (item?.turnId !== command) continue;
          if (nativeActionKinds.has(item.kind)) return;
          if (item.kind === "userMessage") {
            if (acceptedInput || item.commandId !== command || item.status !== "completed") return;
            acceptedInput = true;
          } else if (item.kind === "agentMessage") {
            if (!acceptedInput || typeof item.itemId !== "string" || !item.itemId || answers.has(item.itemId)
              || typeof item.text !== "string" || item.status !== "completed" || item.truncated === true) return;
            answers.set(item.itemId, item.text);
          }
        }
        if (!acceptedInput || !answers.size) return;
        return { sessionId: id, turnId: command, terminal: "completed", answer: [...answers.values()].join("") };
      } finally { opening = undefined; }
    },
    run(params) {
      if (closed || turn || params.sessionId !== sessionId || !isMuseSessionId(params.commandId)) return Promise.reject(closed ?? bad());
      return new Promise((resolve, reject) => {
        const active: Turn = { sessionId: params.sessionId, commandId: params.commandId, items: new Map(), bytes: 0, resolve, reject,
          timer: setTimeout(() => stop(new MuseMspError("muse_msp_deadline")), options.turnMs ?? 180_000) };
        turn = active;
        void request("turn/start", { sessionId, commandId: params.commandId, input: params.input }).then(({ result }) => {
          if (result?.commandId !== active.commandId || result.turnId !== active.commandId || result.status !== "accepted") throw bad();
          if (result.disposition === "started" && result.startedNewTurn === true) active.admission = "started";
          else if (result.disposition === "queued" && result.startedNewTurn === false) active.admission = "queued";
          else throw bad();
          finish(active);
        }).catch(error => stop(error instanceof MuseMspError ? error : bad()));
      });
    },
  };
}
