import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openAgySessionStore } from "../../src/adapters/agy-acp/continuation";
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
