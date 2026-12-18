import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ACP_TRUNCATION_NOTICE, acpPromptBlocks, buildAcpPrompt, MAX_ACP_PROMPT_BYTES, type AcpPromptStats } from "../../src/adapters/agy-acp/acp";
import { clientTranscriptTokens, floorTranscriptUsage, withClientTranscriptFloor } from "../../src/adapters/agy-acp/transcript-usage";
import { stageClientTools } from "../../src/adapters/agy-acp/client-tools";
import { createTurnWorkspace } from "../../src/adapters/agy-acp/process";
import type { OcxParsedRequest, OcxTool } from "../../src/types";
import { methods, parsed, provider, run, script, terminal } from "../fixtures/agy-acp/harness";
import { openAgySessionStore } from "../../src/adapters/agy-acp/continuation";
import { AGY_IDLE_RESUME_CLARIFICATION } from "../../src/adapters/agy-acp/idle-resume";
import { removeTreeWithRetry } from "../helpers/remove-tree";

let home: string;
function fixture() {
  home = mkdtempSync(join(tmpdir(), "ocx-agy-cold-"));
  return { parsed: parsed({ _agyAcpThreadId: crypto.randomUUID() }),
    deps: { openSessionStore: () => openAgySessionStore(home), createWorkspace: () => createTurnWorkspace(home) } };
}
afterEach(async () => { if (home) await removeTreeWithRetry(home); });

test.each([false, true])("fresh processes clarify each resume without hiding restart notices (unexpected exit: %s)", async unexpected => {
  const opts = fixture();
  const first = await run(script((frame, api) => {
    if (frame.method !== "session/prompt") return;
    api.notify({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "hello" } });
    api.reply(frame.id, { stopReason: "end_turn" });
    if (unexpected) api.exit(1);
    return true;
  }, { resume: true }), opts);
  expect(terminal(first)).toMatchObject([{ type: "done" }]);
  expect(existsSync(first.cwd)).toBe(false);
  expect(JSON.stringify(first.sent)).not.toContain(AGY_IDLE_RESUME_CLARIFICATION);
  const notice = "[Notice] All your subagents and background tasks have been stopped due to server restart.";
  for (const [i, update] of [
    { sessionUpdate: "notice", title: notice },
    { sessionUpdate: "notice", title: "Runtime notice", description: "[Notice] All your background tasks have been stopped due to server restart. Please resume." },
    { sessionUpdate: "notice", title: "Server restart scheduled for maintenance" },
    { sessionUpdate: "user_message_chunk", title: notice },
  ].entries()) {
    const question = `follow-up after idle reclaim ${i}`;
    opts.parsed.context.messages.push({ role: "assistant", content: [{ type: "text", text: "hello" }] }, { role: "user", content: question });
    const resumed = await run(script((frame, api) => {
      if (frame.method !== "session/prompt") return;
      api.notify(update);
      api.notify({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "hello" } });
      api.reply(frame.id, { stopReason: "end_turn" });
      return true;
    }, { resume: true }), opts);
    expect(methods(resumed)).toEqual(["initialize", "session/resume", "session/prompt"]);
    expect(resumed.sent[1]!.params.sessionId).toBe("s1");
    const prompt = resumed.sent[2]!.params.prompt;
    expect(prompt[0].text).toContain(AGY_IDLE_RESUME_CLARIFICATION);
    expect(prompt.map((block: { text: string }) => block.text).join("").split(AGY_IDLE_RESUME_CLARIFICATION)).toHaveLength(2);
    expect(prompt.at(-1).text).toContain(question);
    expect(JSON.stringify(prompt)).not.toContain("hi there");
    expect(resumed.events.some(e => e.type === "heartbeat")).toBe(true);
    expect(JSON.stringify(resumed.events)).not.toContain(update.title);
    expect(terminal(resumed)).toMatchObject([{ type: "done" }]);
    expect(existsSync(resumed.cwd)).toBe(false);
  }
});

describe("Prompt-cache stability and Issue #9344 long-conversation verification", () => {
  test("canonical MCP tool ordering keeps catalog, instruction, and durable session identical across reordered tool arrays", async () => {
    const toolA: OcxTool = { name: "alpha_tool", description: "Alpha", parameters: { type: "object", properties: {} } };
    const toolB: OcxTool = { name: "zeta_tool", description: "Zeta", parameters: { type: "object", properties: {} } };

    const dir1 = mkdtempSync(join(tmpdir(), "ocx-agy-order-1-"));
    const dir2 = mkdtempSync(join(tmpdir(), "ocx-agy-order-2-"));
    try {
      const staged1 = await stageClientTools(parsed({ context: { systemPrompt: ["sys"], messages: [{ role: "user", content: "hi" }], tools: [toolB, toolA] } }), dir1);
      const staged2 = await stageClientTools(parsed({ context: { systemPrompt: ["sys"], messages: [{ role: "user", content: "hi" }], tools: [toolA, toolB] } }), dir2);
      expect(readFileSync(join(dir1, "client-tools.json"), "utf8")).toBe(readFileSync(join(dir2, "client-tools.json"), "utf8"));
      expect(staged1.instruction).toBe(staged2.instruction);
    } finally {
      rmSync(dir1, { recursive: true, force: true });
      rmSync(dir2, { recursive: true, force: true });
    }

    const opts = fixture();
    const request = opts.parsed;
    request.context.tools = [toolB, toolA];
    const agent = script(undefined, { resume: true, systemPrompt: "antigravity_meta" });
    const first = await run(agent, opts);
    request.context.tools = [toolA, toolB];
    request.context.messages.push({ role: "assistant", content: [{ type: "text", text: "hello" }] }, { role: "user", content: "turn 2" });
    const second = await run(agent, opts);
    expect(first.spawned + second.spawned).toBe(2);
    expect(first.cwd).not.toBe(second.cwd);
    expect([...methods(first), ...methods(second)]).toEqual(["initialize", "session/new", "session/prompt", "initialize", "session/resume", "session/prompt"]);
    expect(second.sent[1]!.params.sessionId).toBe("s1");
    expect(terminal(second)).toMatchObject([{ type: "done" }]);
  });

  test("Issue #9344: long tool-heavy conversation preserves follow-up turn under replay clipping within the byte budget", () => {
    const filler = Array.from({ length: 15 }, (_, i) => [
      { role: "assistant" as const, content: [{ type: "toolCall" as const, id: `c${i}`, name: "shell_command", arguments: { i } }] },
      { role: "toolResult" as const, toolCallId: `c${i}`, toolName: "shell_command", isError: false, content: `TOOL_OUT_${i}_` + "x".repeat(16_000) },
    ]).flat();
    const longRequest = {
      context: {
        messages: [
          { role: "user", content: "TURN_1_INITIAL_QUESTION" },
          ...filler,
          { role: "assistant", content: [{ type: "text", text: "TURN_1_FINAL_ANSWER" }] },
          { role: "user", content: "<environment_context><cwd>/repo</cwd></environment_context>" },
          { role: "user", content: "TURN_2_SHORT_FOLLOWUP_QUESTION" },
        ],
      },
    } as unknown as OcxParsedRequest;

    const stats: AcpPromptStats[] = [];
    const blocks = acpPromptBlocks(longRequest, false, undefined, s => stats.push(s));
    const rendered = blocks.map(b => b.type === "text" ? b.text : "").join("");
    expect(rendered.startsWith(ACP_TRUNCATION_NOTICE)).toBe(true);
    expect(Buffer.byteLength(rendered, "utf8")).toBeLessThanOrEqual(MAX_ACP_PROMPT_BYTES);
    expect(rendered).toContain("TURN_2_SHORT_FOLLOWUP_QUESTION");
    expect(rendered).toContain("TURN_1_FINAL_ANSWER");
    expect(stats).toHaveLength(1);
    expect(stats[0]!.latestUserPreserved).toBe(true);
    expect(stats[0]!.latestUserClipped).toBe(false);
    expect(stats[0]!.blocksDropped).toBeGreaterThan(0);

    // Direct buildAcpPrompt matches exact budget invariant too.
    expect(buildAcpPrompt(longRequest, false)).toContain("TURN_2_SHORT_FOLLOWUP_QUESTION");
  });

  // Kevin's thread: agy reported ~83k for a Codex transcript that Claude later counted at 1.1M.
  test("reports the client transcript as the context in use when agy's clipped session is smaller", async () => {
    const opts = fixture();
    const req = opts.parsed;
    req.context.messages = [{ role: "user", content: "inspect the pull requests", timestamp: 0 }];
    req.context.tools = [{ name: "exec", description: "Run", parameters: { type: "object", properties: { cmd: { type: "string" } } } }];
    const args = { cmd: "gh pr diff" };
    const first = await run(script((frame, api) => {
      if (frame.method !== "session/prompt") return;
      api.notify({ sessionUpdate: "tool_call", toolCallId: "big", name: "mcp_opencodex_exec", rawInput: args });
      api.reply(frame.id, { stopReason: "end_turn" });
      return true;
    }, { resume: true }), opts);
    expect(terminal(first)).toMatchObject([{ type: "done", stopReason: "tool_use" }]);
    const id = first.events.find(e => e.type === "tool_call_start")!.id;
    req.context.messages.push(
      { role: "assistant", content: [{ type: "toolCall", id, name: "exec", arguments: args }], timestamp: 0 },
      { role: "toolResult", toolCallId: id, toolName: "exec", content: "diff line\n".repeat(60_000), isError: false, timestamp: 0 },
    );
    const h = await run(script((frame, api) => {
      if (frame.method !== "session/prompt") return;
      api.notify({ sessionUpdate: "usage_update", used: 45_000, size: 1_000_000 });
      api.notify({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "done" } });
      api.reply(frame.id, { stopReason: "end_turn", usage: { inputTokens: 44_000, outputTokens: 120 } });
      return true;
    }, { resume: true }), opts);
    expect(methods(h)).toEqual(["initialize", "session/resume", "session/prompt"]);
    const promptFrame = h.sent.find(frame => frame.method === "session/prompt");
    const promptBytes = (promptFrame?.params.prompt as Array<{ text?: string }>).reduce((sum, block) => sum + Buffer.byteLength(block.text ?? ""), 0);
    expect(promptBytes).toBeLessThan(MAX_ACP_PROMPT_BYTES + 1_000);
    const transcript = clientTranscriptTokens(req, provider);
    expect(transcript).toBeGreaterThan(140_000);
    expect(terminal(h)).toEqual([{
      type: "done",
      usage: { inputTokens: 44_000, outputTokens: 120, contextTotalTokens: transcript + 120 },
    }]);
  });

  test("keeps agy's own checkpoint when it is at least the client transcript or cannot be measured, and floors incomplete usage", () => {
    const usage = { inputTokens: 9_000, outputTokens: 100, contextTotalTokens: 9_500 };
    expect(withClientTranscriptFloor(usage, 9_000)).toBe(usage);
    expect(withClientTranscriptFloor({ inputTokens: 9_000, outputTokens: 100 }, 8_000)).toEqual({ inputTokens: 9_000, outputTokens: 100 });
    expect(withClientTranscriptFloor(usage, 20_000)).toEqual({ ...usage, contextTotalTokens: 20_100 });
    const seen: unknown[] = [];
    const emit = floorTranscriptUsage(event => seen.push(event), 20_000);
    emit({ type: "incomplete", reason: "max_output_tokens", usage: { inputTokens: 1_000, outputTokens: 10 } });
    emit({ type: "text_delta", text: "x" });
    emit({ type: "error", message: "failed", usage: { inputTokens: 1_000, outputTokens: 0 } });
    expect(seen).toEqual([
      { type: "incomplete", reason: "max_output_tokens", usage: { inputTokens: 1_000, outputTokens: 10, contextTotalTokens: 20_010 } },
      { type: "text_delta", text: "x" },
      { type: "error", message: "failed", usage: { inputTokens: 1_000, outputTokens: 0 } },
    ]);
    const passthrough = (event: unknown) => seen.push(event);
    expect(floorTranscriptUsage(passthrough, 0)).toBe(passthrough);

    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    const unwalkable = parsed();
    unwalkable.context.messages = [{ role: "assistant", content: [{ type: "toolCall", id: "call_cyclic", name: "exec", arguments: cyclic }], timestamp: 0 }];
    expect(clientTranscriptTokens(unwalkable, provider)).toBe(0);
    const kept: unknown[] = [];
    floorTranscriptUsage(event => kept.push(event), () => clientTranscriptTokens(unwalkable, provider))(
      { type: "done", usage: { inputTokens: 1_000, outputTokens: 10 } },
    );
    expect(kept).toEqual([{ type: "done", usage: { inputTokens: 1_000, outputTokens: 10 } }]);
  });

});
