import { describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { stageClientTools } from "../../src/adapters/agy-acp/client-tools";
import { openAgySessionStore } from "../../src/adapters/agy-acp/continuation";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { createTurnWorkspace } from "../../src/adapters/agy-acp/process";
import type { OcxParsedRequest } from "../../src/types";
import { parsed, run, script, terminal } from "../fixtures/agy-acp/harness";

describe("Antigravity ACP wrapped client tools", () => {
  const tool = { name: "read_fixture", description: "Read a test fixture", parameters: { type: "object", properties: {} } };
  function withTool(): OcxParsedRequest {
    const request = parsed();
    request.context.tools = [tool];
    return request;
  }

  test("lazy MCP capture accepts direct and prefixed tool names, not foreign servers or malformed arguments", async () => {
    const root = mkdtempSync(join(tmpdir(), "ocx-agy-lazy-mcp-"));
    try {
      const request = parsed();
      request.context.tools = [{ ...tool, name: "get_weather", parameters: {
        type: "object", properties: { city: { type: "string" } }, required: ["city"],
      } }, { ...tool, name: "ping" }];
      const staged = await stageClientTools(request, root);
      const base = { ServerName: "opencodex", ToolName: "get_weather" };
      const call = { name: "call_mcp_tool", toolCallId: "lazy-1" };
      const lazy = staged.capture({ ...call, rawInput: { ...base, Arguments: { city: "Tokyo", toolSummary: "Weather" } } });
      expect(lazy?.id).toBe("lazy-1");
      const events = (name: string, args: object) => [
        { type: "tool_call_start", name }, { type: "tool_call_delta", arguments: JSON.stringify(args) }, { type: "tool_call_end" },
      ];
      expect(lazy?.events).toMatchObject(events("get_weather", { city: "Tokyo" }));
      expect(staged.capture({ ...call, toolCallId: "lazy-2", args: {
        ...base, ToolName: "mcp_opencodex_get_weather", Arguments: { city: "Osaka" },
      } })?.events).toMatchObject(events("get_weather", { city: "Osaka" }));
      expect(staged.capture({ ...call, toolCallId: "lazy-3", rawInput: { ...base, ToolName: "ping" } })?.events)
        .toMatchObject(events("ping", {}));
      for (const override of [{ ServerName: "other" }, { ToolName: "missing" }, { Arguments: ["Tokyo"] }, { Arguments: null }]) {
        expect(staged.capture({ ...call, toolCallId: crypto.randomUUID(), rawInput: { ...base, Arguments: { city: "Tokyo" }, ...override } })).toBeUndefined();
      }
    } finally { await removeTreeWithRetry(root); }
  });

  const lazyCall = (path: string, ServerName = "opencodex") => ({
    toolCallId: `lazy-${path}`, name: "call_mcp_tool", rawInput: { ServerName, ToolName: tool.name, Arguments: { path } },
  });
  test("rejects ambiguous wrapped aliases and blank native IDs without removing direct tools", async () => {
    const root = mkdtempSync(join(tmpdir(), "ocx-agy-alias-"));
    try {
      const request = parsed();
      const alias = "mcp_opencodex_read";
      request.context.tools = ["read", alias].map(name => ({ ...tool, name }));
      const staged = await stageClientTools(request, root);
      const wrapped = { ...lazyCall("fixture"), rawInput: { ServerName: "opencodex", ToolName: alias } };
      expect(staged.capture(wrapped)).toBeUndefined();
      expect(staged.capture({ ...wrapped, name: alias, rawInput: {} })?.events[0]).toMatchObject({ name: "read" });
      expect(staged.capture({ ...wrapped, name: `mcp_opencodex_${alias}`, rawInput: {} })?.events[0]).toMatchObject({ name: alias });
      for (const toolCallId of ["", "  "]) {
        expect(staged.capture({ ...wrapped, toolCallId, rawInput: { ...wrapped.rawInput, ToolName: "read" } })).toBeUndefined();
      }
      expect(staged.instruction).toContain("parallel");
    } finally { await removeTreeWithRetry(root); }
  });

  test.each(["first", "last"])("resumes a persisted parallel batch with a large result %s", async order => {
    const root = mkdtempSync(join(tmpdir(), "ocx-agy-parallel-"));
    try {
      const req = withTool();
      req._agyAcpThreadId = crypto.randomUUID();
      const deps = { openSessionStore: () => openAgySessionStore(root), createWorkspace: () => createTurnWorkspace(root) };
      const first = await run(script((frame, api) => {
        if (frame.method !== "session/prompt") return;
        for (const path of ["a", "b", "b"]) api.notify({ sessionUpdate: "tool_call", ...lazyCall(path) });
        api.reply(frame.id, { stopReason: "end_turn" });
        return true;
      }), { parsed: req, deps });
      const calls = first.events.filter(e => e.type === "tool_call_start");
      expect(calls).toHaveLength(2);
      req.context.messages.push({ role: "assistant", timestamp: 1, content: calls.map(({ name, id }) => ({ type: "toolCall", name, id, arguments: {} })) });
      const [a, b] = calls.map(({ name, id }, i) => ({ role: "toolResult" as const, timestamp: 2, toolName: name, toolCallId: id, content: `output${i}`, isError: false }));
      const resume = script(undefined, { resume: true });
      for (const results of [[a!], [b!, b!], [a!, b!, a!]]) {
        const partial = { ...req, context: { ...req.context, messages: [...req.context.messages, ...results] } };
        const rejected = await run(resume, { parsed: partial, deps });
        expect(terminal(rejected)).toMatchObject([{ code: "agy_acp_session_conflict" }]);
        expect(rejected.spawned).toBe(0);
      }
      const large = { ...a!, content: "output0" + "界".repeat(70000) + "END-0" };
      req.context.messages.push(...(order === "first" ? [large, b!] : [b!, large]));
      const next = await run(resume, { parsed: req, deps });
      expect(next.sent.find(f => f.method === "session/resume")?.params.sessionId).toBe("s1");
      const text = next.sent.find(f => f.method === "session/prompt")?.params.prompt.map((p: { text: string }) => p.text).join("");
      expect(text).toContain("[result id=lazy-b]\noutput1");
      expect(text).toContain("[result id=lazy-a]\noutput0");
      expect(text).toContain("tool output omitted");
      expect(text).toContain("END-0");
      expect(text).not.toContain("\uFFFD");
      expect(Buffer.byteLength(text)).toBeLessThanOrEqual(180_000);
      expect(terminal(next)).toMatchObject([{ type: "done" }]);
    } finally { await removeTreeWithRetry(root); }
  });

  test("collects a sibling arriving in a later pipe read before cancellation is acknowledged", async () => {
    let promptId: unknown;
    const result = await run(script((frame, api) => {
      if (frame.method === "session/prompt") {
        promptId = frame.id;
        api.notify({ sessionUpdate: "tool_call", ...lazyCall("a") });
      } else if (frame.method === "session/cancel") {
        setTimeout(() => {
          api.notify({ sessionUpdate: "tool_call", ...lazyCall("b") });
          api.notify({ sessionUpdate: "tool_call", ...lazyCall("failed"), status: "failed" });
          api.reply(promptId, { stopReason: "cancelled", usage: { inputTokens: 14, outputTokens: 3 } });
        }, 5);
      } else return;
      return true;
    }), { parsed: withTool(), deps: { createWorkspace: () => createTurnWorkspace(tmpdir() + "/test-home") } });
    expect(result.sent.filter(frame => frame.method === "session/cancel")).toHaveLength(1);
    expect(result.events.filter(e => e.type === "tool_call_delta").map(e => e.arguments)).toEqual(['{"path":"a"}', '{"path":"b"}']);
    expect(terminal(result)).toMatchObject([{ type: "done", stopReason: "tool_use", usage: { inputTokens: 14, outputTokens: 3 } }]);
  });

  test("keeps the permission sibling when the first call fails and ignores post-reply calls", async () => {
    const result = await run(script((frame, api) => {
      if (frame.method !== "session/prompt") return;
      api.notify({ sessionUpdate: "tool_call", ...lazyCall("first") });
      api.request(321, "session/request_permission", { sessionId: "s1", toolCall: lazyCall("second") });
      api.notify({ sessionUpdate: "tool_call_update", toolCallId: "lazy-first", status: "failed" });
      api.notify({ sessionUpdate: "tool_call_update", toolCallId: "lazy-second", status: "cancelled" });
      api.reply(frame.id, { stopReason: "cancelled" });
      api.notify({ sessionUpdate: "tool_call", ...lazyCall("late") });
      return true;
    }), { parsed: withTool(), deps: { createWorkspace: () => createTurnWorkspace(tmpdir() + "/test-home") } });
    expect(result.events.filter(e => e.type === "tool_call_delta")).toMatchObject([{ arguments: '{"path":"second"}' }]);
    expect(terminal(result)).toMatchObject([{ type: "done", stopReason: "tool_use" }]);
  });

  test("an explicit serial request emits and persists only one surviving call", async () => {
    const root = mkdtempSync(join(tmpdir(), "ocx-agy-serial-"));
    try {
      const req = withTool();
      req._agyAcpThreadId = crypto.randomUUID();
      req.options.parallelToolCalls = false;
      const deps = { openSessionStore: () => openAgySessionStore(root), createWorkspace: () => createTurnWorkspace(root) };
      const first = await run(script((frame, api) => {
        if (frame.method !== "session/prompt") return;
        for (const path of ["drop", "a", "b"]) api.notify({ sessionUpdate: "tool_call", ...lazyCall(path) });
        api.notify({ sessionUpdate: "tool_call_update", toolCallId: "lazy-drop", status: "failed" });
        api.reply(frame.id, { stopReason: "end_turn" });
        return true;
      }), { parsed: req, deps });
      const calls = first.events.filter(e => e.type === "tool_call_start");
      expect(calls).toHaveLength(1);
      expect(first.sent.find(f => f.method === "session/prompt")?.params.prompt[0].text).toContain("one client tool at a time");
      const id = calls[0]!.id;
      req.context.messages.push({ role: "assistant", timestamp: 1, content: [{ type: "toolCall", name: tool.name, id, arguments: {} }] },
        { role: "toolResult", timestamp: 2, toolName: tool.name, toolCallId: id, content: "serial result", isError: false });
      const next = await run(script(undefined, { resume: true }), { parsed: req, deps });
      expect(next.sent.find(f => f.method === "session/prompt")?.params.prompt.at(-1).text).toContain("[result id=lazy-a]\nserial result");
      expect(terminal(next)).toMatchObject([{ type: "done" }]);
    } finally { await removeTreeWithRetry(root); }
  });

  test("relays parallel lazy call_mcp_tool siblings end-to-end", async () => {
    const paths = ["a.ts", "b.ts"];
    const result = await run(script((frame, api) => {
      if (frame.method !== "session/prompt") return;
      api.batch([
        ...paths.map(path => ({ jsonrpc: "2.0", method: "session/update", params: {
          sessionId: "s1", update: { sessionUpdate: "tool_call", ...lazyCall(path), status: "in_progress" },
        } })),
        { jsonrpc: "2.0", id: frame.id, result: { stopReason: "end_turn" } },
      ]);
      return true;
    }), { parsed: withTool(), deps: { createWorkspace: () => createTurnWorkspace(tmpdir() + "/test-home") } });
    expect(result.events.filter(e => e.type === "tool_call_start").map(e => e.name)).toEqual([tool.name, tool.name]);
    expect(result.events.filter(e => e.type === "tool_call_delta").map(e => e.arguments)).toEqual(paths.map(path => JSON.stringify({ path })));
    expect(terminal(result)).toMatchObject([{ type: "done", stopReason: "tool_use", endTurn: false }]);
  });

  test.each(["opencodex", "other"])("cancels lazy permission for %s and relays only the advertised server", async server => {
    const result = await run(script((frame, api) => {
      if (frame.method !== "session/prompt") return;
      api.request(301, "session/request_permission", { sessionId: "s1", toolCall: lazyCall("c.ts", server) });
      if (server === "other") api.reply(frame.id, { stopReason: "end_turn" });
      return true;
    }), { parsed: withTool(), deps: { createWorkspace: () => createTurnWorkspace(tmpdir() + "/test-home") } });
    expect(result.sent.find(frame => frame.id === 301)?.result).toEqual({ outcome: { outcome: "cancelled" } });
    const starts = result.events.filter(event => event.type === "tool_call_start");
    expect(starts.map(event => event.name)).toEqual(server === "other" ? [] : [tool.name]);
    if (server === "opencodex") {
      expect(result.events.find(e => e.type === "tool_call_delta")).toMatchObject({ arguments: JSON.stringify({ path: "c.ts" }) });
      expect(terminal(result)).toMatchObject([{ type: "done", stopReason: "tool_use" }]);
    }
  });

  test("hands a wrapped Antigravity MCP permission request back to the host exactly once", async () => {
    const wrapped = { toolCallId: "wrapped-1", name: "call_mcp_tool", status: "pending",
      rawInput: { ServerName: "opencodex", ToolName: tool.name, Arguments: { rows: [1], toolSummary: "Read fixture" } } };
    const result = await run(script((frame, api) => {
      if (frame.method !== "session/prompt") return;
      api.batch([
        { jsonrpc: "2.0", method: "session/update", params: { sessionId: "s1", update: { sessionUpdate: "tool_call", ...wrapped, status: "in_progress" } } },
        { jsonrpc: "2.0", id: 301, method: "session/request_permission", params: { sessionId: "s1", toolCall: wrapped } },
        { jsonrpc: "2.0", method: "session/update", params: { sessionId: "s1", update: { sessionUpdate: "tool_call_update", toolCallId: wrapped.toolCallId, status: "cancelled" } } },
        { jsonrpc: "2.0", id: frame.id, result: { stopReason: "end_turn" } },
      ]);
      return true;
    }), { parsed: withTool(), deps: { createWorkspace: () => createTurnWorkspace(tmpdir() + "/test-home") } });
    expect(result.sent.find(frame => frame.id === 301)?.result).toEqual({ outcome: { outcome: "cancelled" } });
    expect(result.events.filter(event => event.type === "tool_call_start")).toMatchObject([{ name: tool.name }]);
    expect(result.events.filter(event => event.type === "tool_call_delta")).toMatchObject([{ arguments: '{"rows":[1]}' }]);
    expect(terminal(result)).toMatchObject([{ type: "done", stopReason: "tool_use" }]);
  });

  test.each(["rawInput and args", "args only"])("captures a wrapped todo call first supplied in a permission request (%s)", async (shape) => {
    const req = withTool();
    req.context.tools = [{ name: "todo", description: "List test todos", parameters: {
      type: "object", properties: { action: { type: "string", enum: ["list"] }, id: { type: "number" }, text: { type: "string" } },
      required: ["action", "id", "text"],
    } }];
    const args = { ServerName: "opencodex", ToolName: "todo", Arguments: { action: "list", id: 0, text: "" } };
    const result = await run(script((frame, api) => {
      if (frame.method !== "session/prompt") return;
      api.request(302, "session/request_permission", { sessionId: "s1", toolCall: {
        toolCallId: "wrapped-todo", name: "call_mcp_tool", status: "pending", args,
        ...(shape === "rawInput and args" ? { rawInput: args } : {}),
      } });
      api.reply(frame.id, { stopReason: "end_turn" });
      return true;
    }), { parsed: req, deps: { createWorkspace: () => createTurnWorkspace(tmpdir() + "/test-home") } });
    expect(result.sent.find(frame => frame.id === 302)?.result).toEqual({ outcome: { outcome: "cancelled" } });
    expect(result.events.filter(event => event.type === "tool_call_start" || event.type === "tool_call_delta" || event.type === "tool_call_end")).toMatchObject([
      { type: "tool_call_start", name: "todo" },
      { type: "tool_call_delta", arguments: JSON.stringify(args.Arguments) },
      { type: "tool_call_end" },
    ]);
    expect(terminal(result)).toMatchObject([{ type: "done", stopReason: "tool_use" }]);
  });

  test.each([
    { stop: "end_turn", next: "none", choice: "auto", hostTool: "read", error: true },
    { stop: "end_turn", next: "none", choice: "required", hostTool: "read", error: true },
    { stop: "end_turn", next: "none", choice: "required", hostTool: "todo", error: true },
    { stop: "cancelled", next: "none", choice: "auto", hostTool: "read", error: true },
    { stop: "cancelled", next: "none", choice: "auto", hostTool: "todo", error: true },
    { stop: "end_turn", next: "text", choice: "auto", hostTool: "read", error: false },
    { stop: "end_turn", next: "host-read", choice: "required", hostTool: "read", error: false },
  ] as const)("handles a denied native read followed by $next and $stop ($choice $hostTool)", async ({ stop, next, choice, hostTool, error }) => {
    const req = parsed();
    req.options.toolChoice = choice;
    req.context.tools = [{ ...tool, name: hostTool }];
    const result = await run(script((frame, api) => {
      if (frame.method !== "session/prompt") return;
      const args = { path: "D:/synthetic-host-fixture/SKILL.md" };
      api.notify({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Reading the required skill" } });
      api.request(303, "session/request_permission", { sessionId: "s1", toolCall: {
        toolCallId: "native-read", name: "read_file", status: "pending", rawInput: args,
      } });
      api.notify({ sessionUpdate: "tool_call_update", toolCallId: "native-read", name: "read_file", status: "failed" });
      if (next === "text") api.notify({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "I can still answer." } });
      if (next === "host-read") api.notify({ sessionUpdate: "tool_call", toolCallId: "host-read", name: "call_mcp_tool",
        rawInput: { ServerName: "opencodex", ToolName: "read", Arguments: args } });
      api.reply(frame.id, { stopReason: stop, usage: { inputTokens: 100, outputTokens: 12, thoughtTokens: 8 } });
      return true;
    }), { parsed: req, deps: { createWorkspace: () => createTurnWorkspace(tmpdir() + "/test-home") } });
    expect(result.sent.find(frame => frame.id === 303)?.result).toEqual({ outcome: { outcome: "cancelled" } });
    expect(result.events.filter(event => event.type === "tool_call_start").map(event => event.name)).toEqual(next === "host-read" ? ["read"] : []);
    if (error) expect(terminal(result)).toMatchObject([{ type: "error", code: "agy_acp_native_read_denied", retryable: false,
      message: expect.stringContaining(hostTool === "read" ? "Retry using the client read tool" : "No client read tool"),
      usage: { inputTokens: 100, outputTokens: 12, reasoningOutputTokens: 8 } }]);
    else expect(terminal(result)).toMatchObject([{ type: "done", ...(next === "host-read" ? { stopReason: "tool_use" } : {}) }]);
    if (next === "text") expect(result.events.filter(event => event.type === "text_delta").map(event => event.text).join("")).toBe("I can still answer.");
  });

  test("still errors when a required client tool is not called without any native-read denial", async () => {
    const req = withTool();
    req.options.toolChoice = "required";
    const result = await run(script(), { parsed: req, deps: { createWorkspace: () => createTurnWorkspace(tmpdir() + "/test-home") } });
    expect(terminal(result)).toMatchObject([{ type: "error", code: "agy_acp_protocol", message: expect.stringContaining("required client tool was not called") }]);
    expect(result.events.some(event => event.type === "tool_call_start")).toBe(false);
  });

  test("forwards an MCP tool advertised by the client under its original wire name", async () => {
    const req = parsed();
    req.context.tools = [{ ...tool, namespace: "docs", name: "lookup", description: "Look up test documentation",
      parameters: { type: "object", properties: { query: { type: "string" } } } }];
    const args = { query: "test article" };
    const result = await run(script((frame, api) => {
      if (frame.method !== "session/prompt") return;
      api.request(304, "session/request_permission", { sessionId: "s1", toolCall: {
        toolCallId: "mcp-direct", name: "call_mcp_tool", rawInput: { ServerName: "docs", ToolName: "lookup", Arguments: args },
      } });
      api.request(305, "session/request_permission", { sessionId: "s1", toolCall: {
        toolCallId: "mcp-client", name: "call_mcp_tool", rawInput: { ServerName: "opencodex", ToolName: "docs__lookup", Arguments: args },
      } });
      api.reply(frame.id, { stopReason: "end_turn" });
      return true;
    }), { parsed: req, deps: { createWorkspace: () => createTurnWorkspace(tmpdir() + "/test-home") } });
    for (const id of [304, 305]) {
      expect(result.sent.find(frame => frame.id === id)?.result).toEqual({ outcome: { outcome: "cancelled" } });
    }
    expect(result.events.filter(event => event.type === "tool_call_start" || event.type === "tool_call_delta" || event.type === "tool_call_end")).toMatchObject([
      { type: "tool_call_start", name: "docs__lookup" },
      { type: "tool_call_delta", arguments: JSON.stringify(args) },
      { type: "tool_call_end" },
    ]);
    expect(terminal(result)).toMatchObject([{ type: "done", stopReason: "tool_use" }]);
  });

  test("does not forward malformed or unadvertised wrapped MCP calls", async () => {
    const result = await run(script((frame, api) => {
      if (frame.method !== "session/prompt") return;
      const input = { ServerName: "opencodex", ToolName: tool.name, Arguments: {} };
      const rejected = [{ ...input, ServerName: "other" }, { ...input, ToolName: "other" }, { ...input, Arguments: [] }];
      rejected.forEach((args, i) => api.request(310 + i, "session/request_permission", {
        sessionId: "s1", toolCall: { toolCallId: `wrapped-${i}`, name: "call_mcp_tool", status: "pending", args },
      }));
      api.reply(frame.id, { stopReason: "end_turn" });
      return true;
    }), { parsed: withTool(), deps: { createWorkspace: () => createTurnWorkspace(tmpdir() + "/test-home") } });
    expect(result.events.some(event => event.type === "tool_call_start")).toBe(false);
    for (const id of [310, 311, 312]) {
      expect(result.sent.find(frame => frame.id === id)?.result).toEqual({ outcome: { outcome: "cancelled" } });
    }
    expect(terminal(result)).toMatchObject([{ type: "done" }]);
  });
});
