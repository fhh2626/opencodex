import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { classifyFrame } from "../../src/adapters/agy-acp/acp";
import { mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { newSessionLease, openAgySessionStore, sessionKey } from "../../src/adapters/agy-acp/continuation";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import {
  classifyAgyPromptError,
  classifyAgyStderrLine,
  isValidRfc3339Timestamp,
} from "../../src/adapters/agy-acp/recovery";
import { errorCode, methods, modelOption, parsed, run, script, terminal } from "../fixtures/agy-acp/harness";

let home: string | undefined;
afterEach(async () => { if (home) await removeTreeWithRetry(home); home = undefined; });
function fixture() {
  const root = home = mkdtempSync(join(tmpdir(), "ocx-agy-recovery-"));
  return { parsed: parsed({ _agyAcpThreadId: crypto.randomUUID(), _agyAcpPrincipalSeed: "keyed:" + "a".repeat(64) }),
    deps: { openSessionStore: () => openAgySessionStore(root) } };
}

async function expectBlocked(opts: ReturnType<typeof fixture>, id = "s1") {
  const store = opts.deps.openSessionStore();
  try {
    expect(store.get(sessionKey(opts.parsed, store.principalSecret)!)).toMatchObject({ id, phase: "sending" });
  } finally { store.close(); }
  const replay = await run(script(undefined, { resume: true }), opts);
  expect(errorCode(replay)).toBe("agy_acp_session_conflict");
  expect(replay.spawned).toBe(0);
  expect(replay.sent).toEqual([]);
}

describe("Antigravity ACP recovery classifier (GOAT2 parity)", () => {
  test("classifies transient transport drops and requests restart without retiring session", () => {
    const plan = classifyAgyPromptError({
      code: -32603,
      message: "stream closed: HTTP2 error RST_STREAM before response completed",
    });
    expect(plan).toEqual({
      kind: "transient_transport_drop",
      restartProcess: true,
      retireSession: false,
    });
    expect(classifyAgyPromptError({ code: -32603, message: "HTTP/2 GOAWAY received" })?.kind).toBe("transient_transport_drop");
  });

  test("classifies quota exhaustion with nested and inline timestamps and strictly validates RFC 3339", () => {
    const nested = classifyAgyPromptError({
      code: -32603,
      message: "RESOURCE_EXHAUSTED: model quota reached",
      data: { details: [{ quotaResetTimeStamp: "2026-12-13T04:30:00Z" }] },
    });
    expect(nested).toEqual({
      kind: "quota_exhausted",
      restartProcess: false,
      retireSession: false,
      resetAt: "2026-12-13T04:30:00Z",
    });

    const inline = classifyAgyPromptError({
      code: -32603,
      message: '429 Too Many Requests: {"quotaResetTimeStamp":"2026-12-13T05:00:00+09:00"}',
    });
    expect(inline?.resetAt).toBe("2026-12-13T05:00:00+09:00");

    const badTs = classifyAgyPromptError({
      code: -32603,
      message: "429 Too Many Requests: quotaResetTimeStamp=not-a-valid-date",
    });
    expect(badTs).toEqual({
      kind: "quota_exhausted",
      restartProcess: false,
      retireSession: false,
    });

    const nonShadowed = classifyAgyPromptError({
      code: -32603,
      message: "429 RESOURCE_EXHAUSTED",
      data: { details: [{ resetAt: "soon" }, { quotaResetTimeStamp: "2026-12-15T20:30:00Z" }] },
    });
    expect(nonShadowed?.resetAt).toBe("2026-12-15T20:30:00Z");

    expect(isValidRfc3339Timestamp("2024-02-29T00:00:00Z")).toBe(true);
    expect(isValidRfc3339Timestamp("2025-02-29T00:00:00Z")).toBe(false);
    expect(isValidRfc3339Timestamp("2026-02-31T00:00:00Z")).toBe(false);
    expect(isValidRfc3339Timestamp("2026-04-31T00:00:00Z")).toBe(false);
    expect(isValidRfc3339Timestamp("2026-12-15T12:00:00.123456+09:00")).toBe(true);
  });

  test("classifies corrupted thinking signatures without false positives on benign JSON keys", () => {
    const plan = classifyAgyPromptError({
      code: -32603,
      message: "Invalid thought signature in conversation history (thinking signature mismatch)",
    });
    expect(plan).toEqual({
      kind: "corrupted_thinking_signature",
      restartProcess: true,
      retireSession: true,
    });

    // Echoed JSON key with empty value must NOT trigger corrupted thinking signature.
    expect(classifyAgyPromptError({
      code: -32602,
      message: "invalid parameter",
      data: { thoughtSignature: "" },
    })).toBeUndefined();
  });

  test("gives auth-required errors precedence over recovery classification", () => {
    expect(classifyAgyPromptError({ code: -32000, message: "Authentication required" })).toBeUndefined();
    expect(classifyAgyPromptError({ code: -32603, message: "No browser is available here. Run agy login." })).toBeUndefined();
    expect(classifyAgyPromptError({ code: -32602, message: "invalid parameter: prompt text was empty" })).toBeUndefined();
  });

  test("classifyFrame attaches structured recovery plan without leaking raw child error text", () => {
    const classified = classifyFrame({
      jsonrpc: "2.0",
      id: 4,
      error: {
        code: -32603,
        message: "SECRET_TOKEN_LEAK RESOURCE_EXHAUSTED quotaResetTimeStamp=2026-12-15T18:00:00Z",
      },
    });
    expect(classified).toEqual({
      kind: "response",
      id: 4,
      error: {
        code: -32603,
        recovery: {
          kind: "quota_exhausted",
          restartProcess: false,
          retireSession: false,
          resetAt: "2026-12-15T18:00:00Z",
        },
      },
    });
    expect(JSON.stringify(classified)).not.toContain("SECRET_TOKEN_LEAK");
  });

  test("classifies stderr lines by error severity and ignores INFO/WARN/DEBUG, benign signature mentions, and quota lines", () => {
    expect(classifyAgyStderrLine("ERROR: grpc unavailable: transport closing")).toBe("fail");
    expect(classifyAgyStderrLine("ERROR: stream closed: connection reset")).toBe("fail");
    expect(classifyAgyStderrLine("E1215 10:00:00.000000 123 rpc.cc:42] Invalid thought_signature in history")).toBe("fail_and_retire");
    expect(classifyAgyStderrLine("ERROR: attached thought_signature to turn request")).toBe("ignore");
    expect(classifyAgyStderrLine("ERROR: RESOURCE_EXHAUSTED: 429 Too Many Requests")).toBe("ignore");
    expect(classifyAgyStderrLine("ERROR: RESOURCE_EXHAUSTED: stream closed")).toBe("ignore");
    expect(classifyAgyStderrLine("I1215 10:00:00.000000 429 foo.rs:429] sent 429 bytes")).toBe("ignore");
    expect(classifyAgyStderrLine("WARN: HTTP/2 GOAWAY received, reconnecting")).toBe("ignore");
    expect(classifyAgyStderrLine("DEBUG: attached thought_signature to turn request")).toBe("ignore");
    expect(classifyAgyStderrLine("INFO ready")).toBe("ignore");
  });

  test("quarantine survives reopening and pressure beyond the former 256-entry FIFO", () => {
    const { deps } = fixture();
    const store = deps.openSessionStore();
    try {
      for (let i = 0; i < 260; i++) {
        const key = `key-${i}`, lease = newSessionLease();
        expect(store.reserveCreation(key, "fixture", lease)).toBe(true);
        expect(store.bind(key, lease, `sess-${i}`)).toBe(true);
        expect(store.beginPrompt(key, lease)).toBe(true);
      }
    } finally { store.close(); }
    const next = deps.openSessionStore();
    try {
      for (let i = 0; i < 260; i++) {
        expect(next.get(`key-${i}`)).toMatchObject({ phase: "sending", id: `sess-${i}` });
        expect(next.prepare(`key-${i}`, `sess-${i}`, null, newSessionLease())).toBe(false);
      }
    } finally { next.close(); }
  });
});

describe("Antigravity ACP recovery end-to-end turn handling", () => {
  test("surfaces RPC quota exhaustion as fixed HTTP 429 with validated RFC 3339 reset timestamp", async () => {
    const opts = fixture();
    const result = await run(script((frame, api) => {
      if (frame.method !== "session/prompt") return;
      api.batch([{
        jsonrpc: "2.0",
        id: frame.id,
        error: {
          code: -32603,
          message: "SECRET_INTERNAL_DETAIL RESOURCE_EXHAUSTED",
          data: { details: [{ quotaResetTimeStamp: "2026-12-15T20:30:00Z" }] },
        },
      }]);
      return true;
    }), opts);
    expect(terminal(result)).toMatchObject([{
      type: "error",
      status: 429,
      errorType: "rate_limit_error",
      code: "agy_acp_quota_exhausted",
      message: expect.stringContaining("2026-12-15T20:30:00Z"),
    }]);
    expect(JSON.stringify(result.events)).not.toContain("SECRET_INTERNAL_DETAIL");
    await expectBlocked(opts);
  });

  test("transient transport drop after dispatch prevents replay without leaking raw text", async () => {
    const opts = fixture();
    const result = await run(script((frame, api) => {
      if (frame.method !== "session/prompt") return;
      api.error(frame.id, -32603, "SECRET_HOST stream closed: HTTP2 error RST_STREAM");
      return true;
    }, { resume: true }), opts);
    expect(terminal(result)).toMatchObject([{
      type: "error",
      status: 502,
      code: "agy_acp_protocol",
      retryable: false,
      message: expect.stringContaining("transient transport drop"),
    }]);
    expect(JSON.stringify(result.events)).not.toContain("SECRET_HOST");
    await expectBlocked(opts);
  });

  test("corrupted thinking signature on session/prompt blocks even a tool-result follow-up", async () => {
    const opts = fixture();
    const result = await run(script((frame, api) => {
      if (frame.method !== "session/prompt") return;
      api.error(frame.id, -32603, "SECRET_RAW Invalid thought_signature mismatch in history");
      return true;
    }, { resume: true }), opts);
    expect(terminal(result)).toMatchObject([{
      type: "error",
      status: 502,
      code: "agy_acp_protocol",
      retryable: false,
      message: expect.stringContaining("corrupted thinking signature"),
    }]);
    expect(JSON.stringify(result.events)).not.toContain("SECRET_RAW");
    expect(result.removed).toBe(true);
    await expectBlocked(opts);
    const followUp = parsed({
      ...opts.parsed,
      context: {
        messages: [
          ...opts.parsed.context.messages,
          { role: "assistant", content: [{ type: "toolCall", id: "call_poisoned", name: "exec", arguments: {} }] },
          { role: "toolResult", toolCallId: "call_poisoned", toolName: "exec", content: "ok", isError: false },
        ],
      },
    });
    await expectBlocked({ ...opts, parsed: followUp });
  });

  test("fresh model selection corruption blocks retry before spawn", async () => {
    const opts = fixture();
    const failed = await run(script((frame, api) => {
      if (frame.method !== "session/set_config_option") return;
      api.error(frame.id, -32603, "Invalid thinking_signature when loading conversation");
      return true;
    }, { resume: true, initial: [modelOption("other", ["other", "gemini-3.8-flash"])] }), opts);
    expect(methods(failed)).toEqual(["initialize", "session/new", "session/set_config_option"]);
    expect(errorCode(failed)).toBe("agy_acp_protocol");
    await expectBlocked(opts);
  });

  test.each(["initialize RPC", "initialize stderr", "resume", "resume mixed stderr", "resume busy", "resume busy through cleanup"])("corrupted thinking signature: %s preserves the correct durable state", async mode => {
    const opts = fixture();
    const first = await run(script((frame, api) => {
      if (frame.method === "session/new") {
        api.reply(frame.id, {
          sessionId: "s-poisoned",
          configOptions: [
            { id: "model", name: "Model", category: "model", type: "select", currentValue: "gemini-3.8-flash", options: [{ value: "gemini-3.8-flash", name: "gemini-3.8-flash" }] },
          ],
        });
        return true;
      }
      if (frame.method === "session/prompt") {
        api.notify({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "first answer" } }, "s-poisoned");
        api.reply(frame.id, { stopReason: "end_turn" });
        // Exit immediately after answering so turn 2 performs a cold session/resume on a fresh child.
        api.exit(0);
        return true;
      }
    }, { resume: true }), opts);
    expect(terminal(first)).toMatchObject([{ type: "done" }]);

    const followUp = parsed({
      ...opts.parsed,
      context: {
        systemPrompt: ["be brief"],
        messages: [
          ...opts.parsed.context.messages,
          { role: "assistant", content: [{ type: "text", text: "first answer" }] },
          { role: "user", content: "continue" },
        ],
      },
    });
    const next = { ...opts, parsed: followUp };
    if (mode.startsWith("initialize")) {
      const failed = await run(script((frame, api) => {
        if (frame.method !== "initialize") return;
        if (mode === "initialize RPC") api.error(frame.id, -32603, "Invalid thinking_signature when loading conversation");
        else api.stderr("ERROR: Invalid thought_signature in conversation history\n");
        return true;
      }, { resume: true }), next);
      expect(methods(failed)).toEqual(["initialize"]);
      expect(errorCode(failed)).toBe(mode === "initialize RPC" ? "agy_acp_protocol" : "agy_acp_harness_failed");
      const store = opts.deps.openSessionStore();
      try {
        expect(store.get(sessionKey(followUp, store.principalSecret)!)).toMatchObject({ id: "s-poisoned", phase: "ready" });
      } finally { store.close(); }
      return;
    }
    let attempts = 0;
    const marked = () => readdirSync(home!).some(name => name.startsWith("agy-acp-sessions.sqlite.quarantine-"));
    const duringWrite: boolean[] = [];
    if (mode.startsWith("resume")) {
      next.deps = { openSessionStore: () => {
        const store = opts.deps.openSessionStore();
        return { ...store, beginPrompt(key, lease) {
          duringWrite.push(marked());
          if (mode.startsWith("resume busy") && (++attempts === 1 || mode === "resume busy through cleanup")) throw new Error("SQLITE_BUSY");
          return store.beginPrompt(key, lease);
        } };
      } };
    }
    const second = await run(script((frame, api) => {
      if (frame.method === "session/resume") {
        if (mode === "resume mixed stderr") {
          api.stderr("ERROR: grpc unavailable: transport closing\nERROR: Invalid thought_signature in conversation history\n");
        } else api.error(frame.id, -32603, "Invalid thinking_signature when loading conversation");
        return true;
      }
    }, { resume: true }), next);
    expect(methods(second)).toEqual(["initialize", "session/resume"]);
    if (mode === "resume mixed stderr") {
      expect(terminal(second)).toHaveLength(1);
      expect(errorCode(second)).toBe("agy_acp_harness_failed");
      await expectBlocked({ ...opts, parsed: followUp }, "s-poisoned");
      expect(duringWrite).toEqual([true]);
      expect(marked()).toBe(false);
      return;
    }
    if (mode.startsWith("resume busy")) expect(errorCode(second)).toBe("agy_acp_session_store");
    else expect(terminal(second)).toMatchObject([{ type: "error", code: "agy_acp_protocol", retryable: false }]);
    expect(duringWrite).toEqual(mode === "resume" ? [true] : [true, true]);
    expect(marked()).toBe(mode === "resume busy through cleanup");
    if (mode === "resume busy through cleanup") {
      expect(attempts).toBe(2);
      const reopened = opts.deps.openSessionStore();
      const exited = spyOn(process, "kill").mockImplementationOnce(() => {
        throw Object.assign(new Error("exited"), { code: "ESRCH" });
      });
      try {
        expect(reopened.get(sessionKey(followUp, reopened.principalSecret)!)).toMatchObject({ phase: "sending" });
      } finally { exited.mockRestore(); reopened.close(); }
    }
    await expectBlocked({ ...opts, parsed: followUp }, "s-poisoned");
  });

  test.each(["cancelled", "end_turn"])("signature corruption during reap blocks settlement after %s", async stopReason => {
    const opts = fixture();
    let reportCorruption: () => void;
    const failed = await run(script((frame, api) => {
      if (frame.method !== "session/prompt") return;
      reportCorruption = () => api.stderr("ERROR: Invalid thought_signature in conversation history\n");
      api.reply(frame.id, { stopReason });
      return true;
    }), { ...opts, deps: { ...opts.deps, reap: async () => { reportCorruption(); } } });
    await expectBlocked(opts);
    expect(terminal(failed)).toMatchObject([{ type: "error", code: "agy_acp_harness_failed", retryable: false }]);
  });

  test("stderr corrupted thinking signature fails the turn and retires the session while WARN GOAWAY is ignored", async () => {
    const opts = fixture();
    const healthy = await run(script((frame, api) => {
      if (frame.method !== "session/prompt") return;
      api.stderr("WARN: HTTP/2 GOAWAY received, reconnecting\n");
      api.stderr("INFO: attached thought_signature\n");
      api.notify({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "still healthy" } });
      api.reply(frame.id, { stopReason: "end_turn" });
      return true;
    }));
    expect(terminal(healthy)).toMatchObject([{ type: "done" }]);

    const poisoned = await run(script((frame, api) => {
      if (frame.method !== "session/prompt") return;
      api.stderr("ERROR: Invalid thought_signature in conversation history\n");
      return true;
    }), opts);
    expect(errorCode(poisoned)).toBe("agy_acp_harness_failed");
    await expectBlocked(opts);
  });
});
