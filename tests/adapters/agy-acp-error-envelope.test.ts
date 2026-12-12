import { describe, expect, test } from "bun:test";
import { MAX_SUMMARY_PROMPT_BYTES, PI_SUMMARY_INSTRUCTION } from "../../src/adapters/agy-acp/compaction";
import { acpPromptBlocks } from "../../src/adapters/agy-acp/acp";
import { parsed, run, script, terminal } from "../fixtures/agy-acp/harness";

const envelope = "INVALID_ARGUMENT (code 400): * GenerateContentRequest.tools[0].parameters: missing field.";
async function turn(text: string, activity?: "thinking" | "tool") {
  return run(script((frame, api) => {
    if (frame.method !== "session/prompt") return;
    if (activity === "thinking") api.notify({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "think" } });
    if (activity === "tool") api.notify({ sessionUpdate: "tool_call", toolCallId: "t", title: "read" });
    for (const part of [text.slice(0, 12), text.slice(12)]) api.notify({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: part } });
    api.reply(frame.id, { stopReason: "end_turn" });
    return true;
  }));
}
const textOf = (events: Awaited<ReturnType<typeof turn>>["events"]) => events.filter(e => e.type === "text_delta").map(e => e.type === "text_delta" ? e.text : "").join("");
describe("upstream invalid argument envelope", () => {
  for (const text of [envelope, `\n⚠ ${envelope}\n`, `${envelope}\n* GenerateContentRequest.other: missing field.`]) test("maps a whole error envelope", async () => {
    const result = await turn(text);
    expect(terminal(result)).toEqual([{ type: "error", status: 400, errorType: "invalid_request_error", code: "agy_acp_upstream_invalid_argument", message: "Antigravity CLI (ACP) reported an invalid upstream request." }]);
    expect(textOf(result.events)).toBe("");
  });
  for (const [text, activity] of [[`The API returned ${envelope}`, undefined], [`${envelope}\nmore prose`, undefined], [envelope, "thinking"], [envelope, "tool"], [`${envelope}${"x".repeat(8192)}`, undefined], [`\`\`\`\n${envelope}\n\`\`\``, undefined]] as const) test("preserves non-envelope output", async () => {
    const result = await turn(text, activity);
    expect(textOf(result.events)).toBe(text);
    expect(terminal(result)[0]?.type).toBe("done");
  });
});

test("provider diagnostics report only numeric clipping facts", async () => {
  const { setDebugSettings, clearDebugSettings } = await import("../../src/lib/debug-settings");
  const { getDebugLogEntries, resetDebugLogBufferForTests } = await import("../../src/lib/debug-log-buffer");
  setDebugSettings({ debug: true });
  resetDebugLogBufferForTests();
  try {
    const request = parsed();
    // Inject optional replay blocks after first-turn admission. Real multi-turn histories
    // require a bound cursor or a lossless archive and cannot be silently clipped.
    await run(script(frame => {
      if (frame.method === "session/new") request.context.messages.unshift(
        { role: "user", content: "SECRET".repeat(40000) },
        { role: "assistant", content: [{ type: "text", text: "history" }] },
      );
    }), { parsed: request });
    const lines = getDebugLogEntries().filter(e => e.line.startsWith("[ocx:agy-acp:"));
    const budget = lines.find(e => e.line.includes(":prompt-budget]"));
    const data = JSON.parse(budget!.line.split("] ")[1]!);
    expect(data.ingressBytes).toBeGreaterThan(data.promptBytes);
    expect(data.blocksClipped + data.blocksDropped).toBeGreaterThan(0);
    expect(data.latestUserPreserved).toBe(true);
    expect(Object.values(data).every(v => typeof v === "number" || typeof v === "boolean")).toBe(true);
    expect(JSON.stringify(lines)).not.toContain("SECRET");
    resetDebugLogBufferForTests();
    await run(script());
    expect(getDebugLogEntries().some(e => e.line.includes(":prompt-budget]"))).toBe(false);
  } finally { clearDebugSettings(); resetDebugLogBufferForTests(); }
});

test.each([true, false])("provider diagnostics report only fixed codes for local envelope and policy failures (local: %s)", async local => {
  const { setDebugSettings, clearDebugSettings } = await import("../../src/lib/debug-settings");
  const { getDebugLogEntries, resetDebugLogBufferForTests } = await import("../../src/lib/debug-log-buffer");
  setDebugSettings({ debug: true });
  resetDebugLogBufferForTests();
  try {
    const result = local ? await turn(envelope) : await run(script(), { local: false });
    const code = local ? "agy_acp_upstream_invalid_argument" : (terminal(result)[0] as { code: string }).code;
    const entry = getDebugLogEntries().find(e => e.line.includes("agy-acp:failure]"));
    expect(JSON.parse(entry!.line.split("] ")[1]!)).toEqual({ code });
  } finally { clearDebugSettings(); resetDebugLogBufferForTests(); }
});

function summaryRequest(text: string) {
  const instructions = `${PI_SUMMARY_INSTRUCTION}\n\nDo NOT continue the conversation. Do NOT respond to any questions in the conversation. ONLY output the structured summary.`;
  const content = `<conversation>\n[User]: ${text}\n</conversation>\n\nThe messages above are a conversation to summarize. Create a structured context checkpoint summary that another LLM will use to continue the work.\n\nUse this EXACT format:`;
  return parsed({ _agyAcpSummaryTurn: true, _rawBody: { instructions, input: [{ role: "user", content }] },
    context: { systemPrompt: [instructions], messages: [{ role: "user", content, timestamp: 0 }] } });
}

test.each([0, 1024])("a Pi summary accounts for the per-turn tool instruction before creating a session (%s bytes of headroom)", async headroom => {
  const bare = acpPromptBlocks(summaryRequest(""), true)[0];
  if (bare?.type !== "text") throw new Error("expected text-only summary fixture");
  const request = summaryRequest("x".repeat(MAX_SUMMARY_PROMPT_BYTES - Buffer.byteLength(bare.text) - headroom));
  const result = await run(script(), { parsed: request });
  if (headroom === 0) {
    expect(terminal(result)).toMatchObject([{ type: "error", code: "context_length_exceeded" }]);
    expect(result.probed).toBe(0);
    expect(result.sent).toEqual([]);
  } else {
    expect(terminal(result)).toMatchObject([{ type: "done" }]);
    expect(result.sent.some(frame => frame.method === "session/prompt")).toBe(true);
  }
});

test.each([
  [envelope, "agy_acp_upstream_invalid_argument", false],
  [envelope, "agy_acp_upstream_invalid_argument", true],
  ["\n⚠ Model quota reached for this fixture\n", "agy_acp_quota_exhausted", false],
  ["\n⚠ Model quota reached for this fixture\n", "agy_acp_quota_exhausted", true],
] as const)("a Pi summary does not publish an ACP error as checkpoint text (%s, %s, thinking: %s)", async (text, code, thinking) => {
  const request = summaryRequest("fixture");
  const result = await run(script((frame, api) => {
    if (frame.method !== "session/prompt") return;
    if (thinking) api.notify({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "fixture reasoning" } });
    api.notify({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: text.slice(0, 7) } });
    api.notify({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: text.slice(7) } });
    api.reply(frame.id, { stopReason: "end_turn" });
    return true;
  }), { parsed: request });
  expect(terminal(result)).toMatchObject([{ type: "error", code }]);
  expect(textOf(result.events)).toBe("");
  expect(result.events.some(event => event.type === "thinking_delta")).toBe(false);
});

test("the envelope check stays linear on adversarial bullet text", async () => {
  const { AcpInvalidArgumentGate } = await import("../../src/adapters/agy-acp/error-envelope");
  for (const tail of ["\n*", "\n* ok"]) {
    const released: string[] = [];
    const gate = new AcpInvalidArgumentGate(text => { released.push(text); return true; });
    const text = "INVALID_ARGUMENT (code 400): " + "* a ".repeat(1500) + tail;
    gate.pushText(text);
    const started = performance.now();
    const matched = gate.finish();
    expect(performance.now() - started).toBeLessThan(100);
    expect(matched).toBe(tail === "\n* ok");
    expect(released.join("")).toBe(matched ? "" : text);
  }
});
