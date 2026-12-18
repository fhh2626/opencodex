import { describe, expect, test } from "bun:test";
import { AGY_CLIENT_TOOL_DISABLED_BUILTINS, agyDisabledTools, sessionNewFrame, sessionResumeFrame } from "../../src/adapters/agy-acp/acp";
import { tmpdir } from "node:os";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { createTurnWorkspace } from "../../src/adapters/agy-acp/process";
import { openAgySessionStore } from "../../src/adapters/agy-acp/continuation";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { methods, parsed, run, script, terminal } from "../fixtures/agy-acp/harness";

describe("Antigravity session metadata", () => {
  for (const [version, tools] of [
    ["1.4.1", ["schedule"]], ["1.4.2", ["run_workflow", "schedule"]],
    ["1.4.5", ["run_workflow", "schedule"]], ["1.4.6", ["schedule"]],
    ["1.5.20", ["schedule"]],
  ] as const) test(`disabled tools for ${version}`, () => expect(agyDisabledTools(version)).toEqual(tools));

  test("merges metadata with either system prompt mode", () => {
    expect(sessionNewFrame(1, "/tmp", "hello", [], "antigravity_meta", "1.5.20")).toEqual({ jsonrpc: "2.0", id: 1, method: "session/new", params: { cwd: "/tmp", mcpServers: [], _meta: { antigravity: { disabledTools: ["schedule"], systemPrompt: { append: "hello" } } } } });
    expect(sessionNewFrame(1, "/tmp", "hello", [], "session", "1.5.20")).toEqual({ jsonrpc: "2.0", id: 1, method: "session/new", params: { cwd: "/tmp", mcpServers: [], _meta: { antigravity: { disabledTools: ["schedule"] } }, systemPrompt: { mode: "append", content: [{ type: "text", text: "hello" }] } } });
    expect(sessionResumeFrame(2, "s", "/tmp", [], "1.5.20")).toEqual({ jsonrpc: "2.0", id: 2, method: "session/resume", params: { sessionId: "s", cwd: "/tmp", mcpServers: [], _meta: { antigravity: { disabledTools: ["schedule"] } } } });
  });
  test("adapter sends disabled tools on session/new", async () => {
    const result = await run(script());
    expect(result.sent.find(f => f.method === "session/new")?.params._meta).toEqual({ antigravity: { disabledTools: ["schedule", ...AGY_CLIENT_TOOL_DISABLED_BUILTINS] } });
  });

  test.each(["empty", "none"] as const)("instructs Gemini to answer without tools when no client tools are staged (%s)", async choice => {
    const request = parsed();
    if (choice === "none") {
      request.options.toolChoice = "none";
      request.context.tools = [{ name: "read", description: "A disabled tool", parameters: { type: "object", properties: {} } }];
    }
    const result = await run(script(), { parsed: request });
    expect(result.sent.find(frame => frame.method === "session/new")?.params.mcpServers).toEqual([]);
    const prompt = result.sent.find(frame => frame.method === "session/prompt")?.params.prompt[0].text;
    expect(prompt).toContain("No client tools are available for this turn. Answer without tools");
    expect(prompt).toContain("or call MCP servers directly from the CLI, even as a fallback.");
    expect(prompt).not.toContain("mcp_opencodex_read");
  });

  test.each([false, true])("uses the current tool catalog after resume (starts with read: %s)", async startsWithRead => {
    const home = mkdtempSync(join(tmpdir(), "ocx-agy-catalog-"));
    const request = parsed({ _agyAcpThreadId: crypto.randomUUID() });
    const read = { name: "read", description: "Test read", parameters: { type: "object", properties: {} } };
    const opts = { parsed: request, deps: { openSessionStore: () => openAgySessionStore(home),
      createWorkspace: () => createTurnWorkspace(tmpdir() + "/test-home") } };
    const agent = script(undefined, { systemPrompt: true, resume: true });
    try {
      request.context.tools = startsWithRead ? [read] : [];
      const first = await run(agent, opts);
      expect(terminal(first)).toMatchObject([{ type: "done" }]);
      const system = first.sent.find(frame => frame.method === "session/new")?.params.systemPrompt.content[0].text;
      expect(system).toContain("or call MCP servers directly from the CLI");
      expect(system).not.toMatch(/No client tools are available|mcp_opencodex_read/);
      const policy = first.sent.find(frame => frame.method === "session/prompt")?.params.prompt[0].text;
      expect(policy).toContain(startsWithRead ? "mcp_opencodex_read" : "No client tools are available");
      request.context.messages.push({ role: "assistant", content: [{ type: "text", text: "hello" }], timestamp: 1 },
        { role: "user", content: "follow-up", timestamp: 2 });
      request.context.tools = startsWithRead ? [] : [read];
      const resumed = await run(agent, opts);
      expect(terminal(resumed)).toMatchObject([{ type: "done" }]);
      expect(methods(resumed)).toEqual(["initialize", "session/resume", "session/prompt"]);
      const servers = resumed.sent[1]?.params.mcpServers;
      if (startsWithRead) expect(servers).toEqual([]);
      else expect(servers).toMatchObject([{ name: "opencodex" }]);
      const current = resumed.sent[2]?.params.prompt[0].text;
      expect(current).toContain(startsWithRead ? "No client tools are available" : "mcp_opencodex_read");
      expect(current).not.toContain(startsWithRead ? "mcp_opencodex_read" : "No client tools are available");
    } finally { await removeTreeWithRetry(home); }
  });

  test.each([
    { name: "read", systemPrompt: true }, { name: "todo", systemPrompt: true }, { name: "todo", systemPrompt: false },
  ])("instructs Gemini to use only advertised client tools ($name, system prompt extension: $systemPrompt)", async ({ name, systemPrompt }) => {
    const request = parsed();
    request.context.tools = [{ name, description: "Test tool", parameters: { type: "object", properties: {} } }];
    const result = await run(script(undefined, { systemPrompt }), {
      parsed: request, deps: { createWorkspace: () => createTurnWorkspace(tmpdir() + "/test-home") },
    });
    const params = result.sent.find(f => f.method === "session/new")?.params;
    expect(params?.mcpServers).toMatchObject([{ name: "opencodex" }]);
    expect(params?._meta.antigravity.disabledTools).toEqual(["schedule", ...AGY_CLIENT_TOOL_DISABLED_BUILTINS]);
    const prompt = result.sent.find(f => f.method === "session/prompt")?.params.prompt[0].text;
    expect(prompt).toContain('use only the tools the client exposes through the "opencodex" MCP server.');
    expect(prompt).toContain('tools from MCP servers connected to the client, as long as they are listed below.');
    expect(prompt).toContain('or call MCP servers directly from the CLI, even as a fallback.');
    expect(prompt).toContain('use call_mcp_tool only to reach a listed tool');
    expect(prompt).toContain('If no listed tool fits, answer without tools when possible or explain what is unavailable.');
    if (name === "read") {
      expect(prompt).toContain("including skill files outside the project");
      expect(prompt).toContain("Call mcp_opencodex_read or use call_mcp_tool with ServerName=opencodex, ToolName=read");
    } else {
      expect(prompt).not.toContain("Host file reads");
    }
  });
});
