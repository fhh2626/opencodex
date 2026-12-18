import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTurnWorkspace } from "../../src/adapters/agy-acp/process";
import { continuationInput, openAgySessionStore, sessionCursor } from "../../src/adapters/agy-acp/continuation";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { errorCode, parsed, run, script, terminal } from "../fixtures/agy-acp/harness";

const seed = "keyed:" + "a".repeat(64);

test.each(["revoked", "wrong thread", "wrong principal", "unavailable"])("rejects %s continuation authority before launch", async mode => {
  const thread = crypto.randomUUID();
  const request = parsed({ _agyAcpThreadId: thread, _agyAcpPrincipalSeed: seed, _agyAcpContinuationAuthority: {
    thread: mode === "wrong thread" ? crypto.randomUUID() : thread,
    seed: mode === "wrong principal" ? "keyed:" + "b".repeat(64) : seed,
    current() { if (mode === "unavailable") throw new Error("fixture"); return mode !== "revoked"; },
  } });
  const result = await run(script(), { parsed: request });
  expect(errorCode(result)).toBe("agy_acp_session_conflict");
  expect(result.spawned).toBe(0);
  expect(result.probed).toBe(0);
});

test.each(["session/new", "session/prompt"])("revocation during %s prevents late success and retires the workspace", async stage => {
  const thread = crypto.randomUUID();
  let active = true;
  const request = parsed({ _agyAcpThreadId: thread, _agyAcpPrincipalSeed: seed,
    _agyAcpContinuationAuthority: { thread, seed, current: () => active } });
  const result = await run(script(frame => { if (frame.method === stage) active = false; }), { parsed: request });
  expect(errorCode(result)).toBe("agy_acp_session_conflict");
  expect(result.sent.filter(frame => frame.method === "session/prompt")).toHaveLength(stage === "session/new" ? 0 : 1);
  expect(result.removed).toBe(true);
  const late = await run(script(), { parsed: request });
  expect(errorCode(late)).toBe("agy_acp_session_conflict");
  expect(late.spawned).toBe(0);
});

test("identical histories across principals resume only the matching durable session", async () => {
  const home = mkdtempSync(join(tmpdir(), "ocx-agy-isolation-"));
  const thread = crypto.randomUUID();
  const deps = { openSessionStore: () => openAgySessionStore(home) };
  const owners = [seed, "keyed:" + "b".repeat(64)].map((owner, i) => ({
    id: `session-${i}`, request: parsed({ _agyAcpThreadId: thread, _agyAcpPrincipalSeed: owner }),
  }));
  try {
    for (const { id, request } of owners) {
      const initial = await run(script((frame, api, state) => {
        if (frame.method === "session/new") api.reply(frame.id, { sessionId: id, configOptions: state.config });
        else if (frame.method === "session/prompt") {
          api.notify({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "hello" } }, id);
          api.reply(frame.id, { stopReason: "end_turn" });
        } else return;
        return true;
      }, { resume: true }), { parsed: request, deps });
      expect(terminal(initial)).toMatchObject([{ type: "done" }]);
      expect(initial.removed).toBe(true);
      request.context.messages.push({ role: "assistant", content: [{ type: "text", text: "hello" }] }, { role: "user", content: "next" });
    }
    for (const { id, request } of owners) {
      const resumed = await run(script((frame, api) => {
        if (frame.method !== "session/prompt") return;
        api.notify({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "continued" } }, id);
        api.reply(frame.id, { stopReason: "end_turn", usage: { inputTokens: 2300, cachedReadTokens: 7500, cachedWriteTokens: 200, outputTokens: 240, thoughtTokens: 90 } });
        return true;
      }, { resume: true }), { parsed: request, deps });
      expect(resumed.sent.find(frame => frame.method === "session/resume")?.params.sessionId).toBe(id);
      expect(terminal(resumed)).toMatchObject([{ type: "done", usage: { inputTokens: 10000, outputTokens: 240,
        cachedInputTokens: 7500, cacheCreationInputTokens: 200, reasoningOutputTokens: 90 } }]);
    }
  } finally { await removeTreeWithRetry(home); }
});

test("tool-result resume validates earlier call/result associations and sends only the native delta", () => {
  const request = parsed();
  const call = (id: string) => ({ type: "toolCall" as const, name: "read", id, arguments: {} });
  const result = (toolCallId: string) => ({ role: "toolResult" as const, toolCallId, toolName: "read", content: "identical", isError: false, timestamp: 1 });
  const prefix = [...request.context.messages, { role: "assistant" as const, content: [call("a"), call("b")], timestamp: 1 }];
  const history = [...prefix, result("a"), result("b")];
  const cursor = JSON.stringify(sessionCursor(history, "", { host: "last", native: "original" }));
  const tail = [{ role: "assistant" as const, content: [call("last")], timestamp: 2 }, result("last")];
  request.context.messages = [...history, ...tail];
  expect(continuationInput(request, cursor)?.context.messages).toEqual([result("original")]);
  request.context.messages = [...prefix, result("b"), result("a"), ...tail];
  expect(continuationInput(request, cursor)).toBeUndefined();
  const failed = [...prefix, { ...result("a"), isError: true }, result("b")];
  request.context.messages = [...failed, ...tail];
  expect(continuationInput(request, cursor)).toBeUndefined();
  const failedCursor = JSON.stringify(sessionCursor(failed, "", { host: "last", native: "original" }));
  expect(continuationInput(request, failedCursor)?.context.messages).toEqual([result("original")]);
  request.context.messages = [...history, ...tail];
  expect(continuationInput(request, failedCursor)).toBeUndefined();
});

test("a compacted prefix cannot resume or replace a real pending tool session", async () => {
  const home = mkdtempSync(join(tmpdir(), "ocx-agy-prefix-"));
  const deps = { openSessionStore: () => openAgySessionStore(home), createWorkspace: () => createTurnWorkspace(home) };
  const request = parsed({ _agyAcpThreadId: crypto.randomUUID() });
  request.context.tools = [{ name: "read", description: "Read", parameters: { type: "object", properties: {} } }];
  try {
    const first = await run(script((frame, api) => {
      if (frame.method !== "session/prompt") return;
      api.notify({ sessionUpdate: "tool_call", name: "mcp_opencodex_read", toolCallId: "native-read", rawInput: {} });
      api.reply(frame.id, { stopReason: "end_turn" });
      return true;
    }, { resume: true }), { parsed: request, deps });
    expect(terminal(first)).toMatchObject([{ type: "done", stopReason: "tool_use" }]);
    const id = first.events.find(e => e.type === "tool_call_start")!.id;
    const tail = [{ role: "assistant" as const, timestamp: 1, content: [{ type: "toolCall" as const, name: "read", id, arguments: {} }] },
      { role: "toolResult" as const, timestamp: 2, toolName: "read", toolCallId: id, content: "contents", isError: false }];
    const original = request.context.messages;
    for (const prefix of [[], [{ role: "user" as const, content: "compacted", timestamp: 0 }]]) {
      request.context.messages = [...prefix, ...tail];
      const refused = await run(script(undefined, { resume: true }), { parsed: request, deps });
      expect(errorCode(refused)).toBe("agy_acp_session_conflict");
      expect(refused.spawned).toBe(0);
      expect(refused.sent).toEqual([]);
    }
    request.context.messages = [...original, ...tail];
    const resumed = await run(script(undefined, { resume: true }), { parsed: request, deps });
    expect(resumed.sent.map(f => f.method)).toEqual(["initialize", "session/resume", "session/prompt"]);
    expect(resumed.sent[1]!.params.sessionId).toBe("s1");
    expect(resumed.cwd).not.toBe(first.cwd);
    expect(JSON.stringify(resumed.sent[2]!.params.prompt)).toContain("native-read");
    expect(terminal(resumed)).toMatchObject([{ type: "done" }]);
    request.context.messages = [...original, tail[0]!, { ...tail[1]!, isError: true },
      { role: "assistant", content: [{ type: "text", text: "hello" }], timestamp: 3 },
      { role: "user", content: "next", timestamp: 4 }];
    const edited = await run(script(undefined, { resume: true }), { parsed: request, deps });
    expect(errorCode(edited)).toBe("agy_acp_session_conflict");
    expect(edited.spawned).toBe(0);
    expect(edited.sent).toEqual([]);
  } finally { await removeTreeWithRetry(home); }
});

test("cold continuation reserves a bound cursor once across overlapping requests", async () => {
  const home = mkdtempSync(join(tmpdir(), "ocx-agy-resume-"));
  const request = parsed({ _agyAcpThreadId: crypto.randomUUID() });
  const deps = { openSessionStore: () => openAgySessionStore(home) };
  const options = { parsed: request, deps };
  try {
    expect(terminal(await run(script(undefined, { resume: true }), options))).toMatchObject([{ type: "done" }]);
    request.context.messages.push({ role: "assistant", content: [{ type: "text", text: "hello" }], timestamp: 1 },
      { role: "user", content: "follow-up", timestamp: 2 });
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const first = run(script((frame, api, state) => {
      if (frame.method !== "session/resume") return;
      started.resolve();
      void release.promise.then(() => api.reply(frame.id, { sessionId: frame.params.sessionId, configOptions: state.config }));
      return true;
    }, { resume: true }), { ...options, deps: { ...deps, turnTimeoutMs: 2_000 } });
    try {
      await Promise.race([started.promise, first]);
      const duplicate = await run(script(undefined, { resume: true }), options);
      expect(errorCode(duplicate)).toBe("agy_acp_session_conflict");
      expect(duplicate.sent).toEqual([]);
    } finally { release.resolve(); await first; }
    const completed = await first;
    expect(terminal(completed)).toMatchObject([{ type: "done" }]);
    expect(completed.sent.map(frame => frame.method)).toEqual(["initialize", "session/resume", "session/prompt"]);
    expect(completed.sent.at(-1)?.params.prompt.at(-1)?.text).toContain("follow-up");
    expect(completed.sent.at(-1)?.params.prompt.at(-1)?.text).not.toContain("hi there");
  } finally { await removeTreeWithRetry(home); }
});
