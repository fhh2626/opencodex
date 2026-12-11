import { describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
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
