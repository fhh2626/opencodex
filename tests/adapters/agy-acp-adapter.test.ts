import { admitAgyFirstTurn } from "../../src/adapters/agy-acp/first-turn";
import { admitAgyHistoryImport, agyHistoryChunkPrompt, prepareAgyHistoryImport } from "../../src/adapters/agy-acp/history-import";
/**
 * Antigravity ACP adapter driven against a scripted fake ACP child (plan 080). No real agy runs.
 */
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, readdirSync, writeFileSync, realpathSync, renameSync, statSync, symlinkSync, utimesSync } from "node:fs";
import * as fsPromises from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { TRANSLATOR_MAX_CALL_ARGUMENT_BYTES } from "../../src/lib/translator-budget";
import { createAgyAcpAdapter, AGY_ACP_ARGS, type AgyAcpDeps } from "../../src/adapters/agy-acp/adapter";
import { agyChildEnv } from "../../src/adapters/agy-acp/env";
import { clearAgyVersionCacheForTests } from "../../src/adapters/agy-acp/binary";
import {
  MAX_ACP_IMAGE_ENCODED_BYTES, MAX_ACP_LINE_BYTES, MAX_ACP_PROMPT_BYTES,
  acpPromptBlocks, AcpPromptTooLarge, AGY_CLIENT_TOOL_DISABLED_BUILTINS,
  MAX_ACP_TOTAL_IMAGE_ENCODED_BYTES,
} from "../../src/adapters/agy-acp/acp";
import { AgyAcpTreeCleanupError, createTurnWorkspace, reapProcessTree, type AgyAcpChild } from "../../src/adapters/agy-acp/process";
import * as windowsAcl from "../../src/lib/windows-secret-acl";
import { parseRequest } from "../../src/responses/parser";
import { newSessionLease, openAgySessionStore } from "../../src/adapters/agy-acp/continuation";
import { runWithRequestPeer } from "../../src/lib/request-peer-scope";
import { createRequestExecutionBudget } from "../../src/lib/request-execution-budget";
import { SendBudgetExhaustedError } from "../../src/lib/upstream-retry";
import type { IncomingMeta } from "../../src/adapters/base";
import type { AdapterEvent, OcxParsedRequest, OcxProviderConfig } from "../../src/types";
import { removeTreeWithRetry } from "../helpers/remove-tree";

type Frame = Record<string, any>;
interface AgentApi {
  reply(id: unknown, result: unknown): void;
  batch(frames: Frame[]): void;
  replyWithUpdate(id: unknown, result: unknown, update: Frame): void;
  endStdout(id?: unknown, result?: unknown): void;
  error(id: unknown, code: number, message: string): void;
  notify(update: Record<string, unknown>, sessionId?: string): void;
  request(id: unknown, method: string, params?: unknown): void;
  stderr(text: string): void;
  exit(code: number): void;
}

class FakeChild extends EventEmitter {
  stdin = new PassThrough();
  stdout = new PassThrough();
  stderr = new PassThrough();
  pid: number | undefined = 4242;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  kill(): boolean { return true; }
}

const SENTINEL = "SENTINEL-prompt-body-7f3a";
const provider = { adapter: "agy-acp", baseUrl: "https://antigravity.google/docs/cli/acp" } as OcxProviderConfig;
const ownerSeed = (letter: "a" | "b" | "c" = "a") => `keyed:${letter.repeat(64)}`;

function modelOption(current: string, values: string[], extra: Record<string, unknown> = { category: "model" }): Frame {
  return { id: "model", name: "Model", type: "select", currentValue: current, options: values.map(value => ({ value, name: value })), ...extra };
}
function thoughtOption(current: string, values = ["low", "medium", "high", "extra", "max"]): Frame {
  return { id: "thought_level", name: "Thinking", category: "thought_level", type: "select", currentValue: current, options: values.map(value => ({ value, name: value[0]!.toUpperCase() + value.slice(1) })) };
}
const OFFERED = ["gemini-3.8-flash", "gemini-4-argon", "claude-opus-5-5"];

function parsed(overrides: Partial<OcxParsedRequest> = {}, reasoning?: string): OcxParsedRequest {
  return {
    modelId: "gemini-3.8-flash", stream: true,
    options: reasoning ? { reasoning } : {},
    context: { systemPrompt: ["be brief"], messages: [{ role: "user", content: "hi there" }] },
    ...overrides,
  } as unknown as OcxParsedRequest;
}

let sessionHome: string | undefined;

interface Harness { events: AdapterEvent[]; sent: Frame[]; spawned: number; probed: number; args: string[]; env: Record<string, string>; cwd: string; removed: boolean }

/** The default agent: answers every phase; `onFrame` may intercept a frame first. */
function script(onFrame?: (frame: Frame, api: AgentApi, state: { config: Frame[] }) => boolean | void, options: { initial?: Frame[]; systemPrompt?: boolean; image?: boolean; stopReason?: string } = {}) {
  return (child: FakeChild, sent: Frame[]) => {
    const state = { config: options.initial ?? [modelOption("gemini-3.8-flash", OFFERED), thoughtOption("high")] };
    const encode = (frame: Frame) => `${JSON.stringify(frame)}\n`;
    const write = (frame: Frame) => child.stdout.write(encode(frame));
    const updateFrame = (update: Frame, sessionId = "s1") => ({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update } });
    const api: AgentApi = {
      reply: (id, result) => write({ jsonrpc: "2.0", id, result }),
      batch: frames => child.stdout.write(frames.map(encode).join("")),
      replyWithUpdate: (id, result, update) => child.stdout.write(encode({ jsonrpc: "2.0", id, result }) + encode(updateFrame(update))),
      endStdout: (id, result) => child.stdout.end(id === undefined ? "" : JSON.stringify({ jsonrpc: "2.0", id, result })),
      error: (id, code, message) => write({ jsonrpc: "2.0", id, error: { code, message } }),
      notify: (update, sessionId) => write(updateFrame(update, sessionId)),
      request: (id, method, params) => write({ jsonrpc: "2.0", id, method, params }),
      stderr: text => child.stderr.write(text),
      exit: code => { child.exitCode = code; child.stdout.end(); child.emit("close", code); },
    };
    let buffer = "";
    child.stdin.on("data", (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
      let index: number;
      while ((index = buffer.indexOf("\n")) >= 0) {
        const frame = JSON.parse(buffer.slice(0, index)) as Frame;
        buffer = buffer.slice(index + 1);
        sent.push(frame);
        if (onFrame?.(frame, api, state)) continue;
        if (frame.method === "initialize") api.reply(frame.id, { protocolVersion: 1, agentCapabilities: { ...(options.systemPrompt ? { sessionCapabilities: { systemPrompt: {} } } : {}), ...(options.image ? { promptCapabilities: { image: true } } : {}) } });
        else if (frame.method === "session/new") api.reply(frame.id, { sessionId: "s1", configOptions: state.config });
        else if (frame.method === "session/set_config_option") {
          state.config = state.config.map(option => option.id === frame.params.configId ? { ...option, currentValue: frame.params.value } : option);
          api.reply(frame.id, { configOptions: state.config });
        } else if (frame.method === "session/prompt") {
          api.notify({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "thinking" } });
          api.notify({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "hello" } });
          api.reply(frame.id, { stopReason: options.stopReason ?? "end_turn" });
        }
      }
    });
  };
}

async function run(agent: ReturnType<typeof script>, opts: {
  parsed?: OcxParsedRequest; headers?: Headers; comboAttempt?: boolean; subagentFallback?: boolean; internalDecisionCall?: boolean; local?: boolean;
  agyAcpUnattendedHttpTurn?: boolean;
  describeAgyPromptImages?: IncomingMeta["describeAgyPromptImages"];
  admitHistory?: boolean;
  deps?: Partial<AgyAcpDeps>; abort?: AbortController; beforeRun?: (child: FakeChild) => void;
  sendAccounting?: Pick<IncomingMeta, "sendBudget" | "beforePhysicalSend" | "onPhysicalSend" | "fundAgyHistoryImport">;
} = {}): Promise<Harness> {
  const h: Harness = { events: [], sent: [], spawned: 0, probed: 0, args: [], env: {}, cwd: "", removed: false };
  const adapter = createAgyAcpAdapter(provider, {
    resolveBinary: () => process.execPath,
    probeVersion: async () => { h.probed++; return { ok: true, version: "1.5.3" }; },
    createWorkspace: async () => ({ dir: "/tmp/ocx-agy-acp-test", tmp: "/tmp/ocx-agy-acp-test/.tmp", remove: async () => { h.removed = true; } }),
    reap: async () => {},
    openSessionStore: () => openAgySessionStore(sessionHome ??= mkdtempSync(join(tmpdir(), "ocx-agy-test-sessions-"))),
    spawn: (_binary, args, options) => {
      h.spawned++; h.args = args; h.env = options.env; h.cwd = options.cwd;
      const child = new FakeChild();
      agent(child, h.sent);
      opts.beforeRun?.(child);
      return child as unknown as AgyAcpChild;
    },
    ...opts.deps,
  });
  const request = { ...(opts.parsed ?? parsed()) };
  const headers = new Headers(opts.headers);
  if (!Object.hasOwn(request, "_agyAcpPrincipalSeed")) request._agyAcpPrincipalSeed = ownerSeed();
  if (!request._codexOwnThreadId && !request._agyAcpThreadId) {
    request._codexOwnThreadId = crypto.randomUUID();
    headers.set("x-opencodex-agy-new-session", "true");
  }
  if (headers.get("x-opencodex-agy-new-session") === "true") admitAgyFirstTurn(request);
  if (opts.admitHistory) admitAgyHistoryImport(request);
  const go = () => adapter.runTurn!(request, {
    headers,
    agyAcpUnattendedHttpTurn: opts.agyAcpUnattendedHttpTurn,
    describeAgyPromptImages: opts.describeAgyPromptImages,
    translatorBudget: undefined as never,
    ...(opts.comboAttempt ? { comboAttempt: true } : {}),
    ...(opts.subagentFallback ? { subagentFallback: true } : {}),
    ...(opts.internalDecisionCall ? { internalDecisionCall: true } : {}),
    ...(opts.abort ? { abortSignal: opts.abort.signal } : {}),
    ...opts.sendAccounting,
  }, event => h.events.push(event));
  await runWithRequestPeer(opts.local === false ? undefined : { local: true }, go);
  return h;
}

const terminal = (h: Harness) => h.events.filter(e => e.type === "done" || e.type === "incomplete" || e.type === "error");
const methods = (h: Harness) => h.sent.filter(f => typeof f.method === "string").map(f => f.method as string);
const errorCode = (h: Harness) => (terminal(h)[0] as { code?: string } | undefined)?.code;
const newSessionHeaders = () => new Headers({ "x-opencodex-agy-new-session": "true" });
const adminShape = "ocx_admin_" + "a_".repeat(21) + "A";
const sessionShape = "ocx_session_" + "b".repeat(43);
const dataKeyShape = "ocx_data_" + "c".repeat(40);
const workspaceTokenShape = "ocxrw_" + "w".repeat(43);
const catalogShape = "ocx_catalog_" + "k".repeat(43);

afterEach(async () => {
  clearAgyVersionCacheForTests();
  if (sessionHome) await removeTreeWithRetry(sessionHome);
  sessionHome = undefined;
});

describe("agy ACP history encoding", () => {
  test("UTF-8 fragments reassemble to every visible message and resolved tool exchange", () => {
    const original = `start ${"文🙂\n".repeat(42_000)} end`;
    const request = parsed({ context: { messages: [
      { role: "user", content: original, timestamp: 1 },
      { role: "assistant", timestamp: 2, content: [
        { type: "text", text: "previous answer" },
        { type: "thinking", thinking: "provider-private reasoning" },
        { type: "toolCall", id: "call-1", name: "fixture", arguments: { value: "参数" }, thoughtSignature: "provider-private signature" },
      ] },
      { role: "toolResult", toolName: "fixture", toolCallId: "call-1", content: "line1\nline2", isError: false, timestamp: 3 },
      { role: "user", content: "current question", timestamp: 4 },
    ] } });
    const history = prepareAgyHistoryImport(request)!;
    expect(history.chunks.length).toBeGreaterThan(1);
    const text = (blocks: (typeof history.chunks)[number]) => blocks.map(block => block.type === "text" ? block.text : "").join("");
    for (const [i, part] of history.chunks.entries()) {
      expect(Buffer.byteLength(text(part))).toBeLessThanOrEqual(144_000);
      expect(Buffer.byteLength(text(agyHistoryChunkPrompt(history, i)))).toBeLessThan(MAX_ACP_PROMPT_BYTES);
    }
    const archive = history.chunks.map(text).join("");
    expect(archive).not.toContain("provider-private");
    expect(archive.trimEnd().split("\n").map(x => JSON.parse(x))).toEqual([
      { role: "user", content: original },
      { role: "assistant", content: [{ type: "text", text: "previous answer" },
        { type: "toolCall", id: "call-1", name: "fixture", arguments: { value: "参数" } }] },
      { role: "toolResult", callId: "call-1", name: "fixture", isError: false, content: "line1\nline2" },
    ]);
    expect(history.current.context.messages).toEqual([request.context.messages.at(-1)]);
  });

  test("archives the leading Pi checkpoint verbatim without treating it as the current user turn", () => {
    const prefix = "The conversation history before this point was compacted into the following summary:";
    const content = `${prefix}\n\n<summary>\nFixture 匹配 🙂\n\n---\n\n**Turn Context (split turn):**\n\nRetained context.\n\n<modified-files>\nfixture.ts\n</modified-files>\n</summary>`;
    const system = { role: "developer", content: "fixture developer", timestamp: 0 } as const;
    const checkpoint = { role: "user", content, timestamp: 1 } as const;
    const kept = { role: "assistant" as const, content: [{ type: "text" as const, text: "kept reply" }], timestamp: 2 };
    const current = { role: "user", content: "current question", timestamp: 3 } as const;
    const build = (messages: OcxParsedRequest["context"]["messages"]) => parsed({ context: { messages } });
    const plan = prepareAgyHistoryImport(build([system, checkpoint, kept, current]))!;
    const archive = plan.chunks.flatMap(chunk => chunk.flatMap(part => part.type === "text" ? [part.text] : [])).join("");
    expect(archive.trimEnd().split("\n").map(line => JSON.parse(line))).toEqual([
      { role: "developer", content: system.content }, { role: "user", content }, { role: "assistant", content: kept.content },
    ]);
    expect(plan.current.context.messages).toEqual([current]);
    const malformed = { ...checkpoint, content: `${prefix}\nnot a Pi wrapper` };
    expect(() => prepareAgyHistoryImport(build([malformed, kept, current]))).toThrow("complete text history");
    expect(() => prepareAgyHistoryImport(build([kept, checkpoint, current]))).toThrow("complete text history");
    expect(prepareAgyHistoryImport(build([checkpoint]))).toBeUndefined();
  });

  test("keeps native images at their exact positions in a fragmented archive", () => {
    const user = { role: "user", content: "now", timestamp: 3 } as const;
    const imageUrl = "data:image/jpeg;base64,AQ==";
    const before = "前🙂".repeat(22_000);
    const request = parsed({ context: { messages: [{ role: "user", timestamp: 1, content: [
      { type: "text", text: before }, { type: "image", imageUrl }, { type: "text", text: "after image" },
    ] }, { role: "assistant", timestamp: 2, content: [{ type: "text", text: "old reply" }] }, user] } });
    const history = prepareAgyHistoryImport(request)!;
    expect(history.hasImages).toBe(true);
    expect(history.chunks.length).toBe(2);
    const blocks = history.chunks.flat();
    const at = blocks.findIndex(part => part.type === "image");
    expect(blocks[at]).toEqual({ type: "image", mimeType: "image/jpeg", data: "AQ==" });
    const textOf = (blocks: typeof blocks) => blocks.flatMap(block => block.type === "text" ? [block.text] : []).join("");
    const left = textOf(blocks.slice(0, at));
    const right = textOf(blocks.slice(at + 1));
    expect(left).toBe(`{"role":"user","content":[{"type":"text","text":"${before}"},{"type":"image","mimeType":"image/jpeg"}`);
    expect(right).toStartWith(',{"type":"text","text":"after image"}]}\n');
    expect(left + right).not.toContain("AQ==");
    expect(() => prepareAgyHistoryImport({ ...request, _rawBody: { input: [
      { role: "user", content: [{ type: "input_image", image_url: "data:image/jpeg;base64,Ag==" }] },
      { role: "assistant", content: "old reply" }, user,
    ] } })).toThrow("complete text history");
  });

  test("rejects unsupported media, incomplete calls and oversize archives instead of cutting them", () => {
    const assistant = { role: "assistant", content: [{ type: "text", text: "old reply" }], timestamp: 2 } as const;
    const user = { role: "user", content: "now", timestamp: 3 } as const;
    const build = (content: OcxParsedRequest["context"]["messages"]) => parsed({ context: { messages: content } });
    const oldAssistant = { ...assistant, content: [...assistant.content] };
    expect(() => prepareAgyHistoryImport(build([{ role: "user", timestamp: 1,
      content: [{ type: "image", imageUrl: "https://fixture.test/image.png" }] }, oldAssistant, user]))).toThrow("complete text history");
    const unresolved = { ...oldAssistant, content: [{ type: "toolCall" as const, id: "unresolved", name: "fixture", arguments: {} }] };
    expect(() => prepareAgyHistoryImport(build([unresolved, user]))).toThrow("resolved tool exchanges");
    expect(() => prepareAgyHistoryImport(build([unresolved, user, { role: "toolResult", toolName: "fixture",
      toolCallId: "unresolved", content: "too late", isError: false, timestamp: 4 }, user]))).toThrow("resolved tool exchanges");
    const withFlattenedMedia = build([{ role: "user", timestamp: 1, content: "[file: file_fixture]" }, oldAssistant, user]);
    expect(() => prepareAgyHistoryImport({ ...withFlattenedMedia, _rawBody: { input: [
      { role: "user", content: [{ type: "input_file", file_id: "file_fixture" }] }, { role: "assistant", content: "old reply" }, user,
    ] } })).toThrow("complete text history");
    expect(() => prepareAgyHistoryImport(build([{ role: "user", timestamp: 1, content: "x".repeat(1_440_001) },
      oldAssistant, user]))).toThrow("exceeds the ACP import limit");
  });
});

describe("agy acp turn", () => {
  test("aborting an uncached version probe reaps it without caching a verdict or spawning ACP", async () => {
    const abort = new AbortController();
    const probe = new FakeChild();
    const calls: string[] = [];
    const deps: Partial<AgyAcpDeps> = {
      probeVersion: undefined,
      spawn: (_binary, args) => {
        calls.push(args[0]!);
        if (args[0] !== "--version") throw new Error("unexpected ACP spawn");
        if (calls.length === 1) {
          queueMicrotask(() => abort.abort());
          // Allow a broken implementation to finish without waiting for the probe timeout.
          setImmediate(() => {
            probe.stdout.write("1.5.3\n");
            probe.emit("close", 0);
          });
          return probe as unknown as AgyAcpChild;
        }
        const next = new FakeChild();
        queueMicrotask(() => next.emit("close", 1));
        return next as unknown as AgyAcpChild;
      },
      reap: async () => { calls.push("reap"); },
    };
    const stopped = await run(script(), { abort, deps });
    expect(stopped.events).toEqual([]);
    expect(stopped.removed).toBe(true);
    expect(calls).toEqual(["--version", "reap"]);
    const next = await run(script(), { deps });
    expect(errorCode(next)).toBe("agy_acp_unavailable");
    expect(calls).toEqual(["--version", "reap", "--version", "reap"]);
  });

  test.each([false, true])("validates all decoded stdout frames before writing a prompt (model changed: %s)", async changed => {
    let sends = 0;
    const h = await run(script((frame, api, state) => {
      if (frame.method !== "session/new") return;
      const model = changed ? "gemini-4-argon" : "gemini-3.8-flash";
      api.replyWithUpdate(frame.id, { sessionId: "s1", configOptions: state.config }, {
        sessionUpdate: "config_option_update", configOptions: [modelOption(model, OFFERED)],
      });
      return true;
    }), { sendAccounting: { onPhysicalSend: () => { sends++; } } });
    expect(methods(h).filter(method => method === "session/prompt")).toHaveLength(changed ? 0 : 1);
    expect(sends).toBe(changed ? 0 : 1);
    expect(terminal(h)).toEqual(changed ? [expect.objectContaining({ code: "agy_acp_model_unproven" })] : [{ type: "done" }]);
  });

  test.each([false, true])("settles when stdout ends with the child still open (valid tail: %s)", async valid => {
    let reaped = false;
    const h = await run(script((frame, api) => {
      if (frame.method !== "session/prompt") return;
      if (valid) api.endStdout(frame.id, { stopReason: "end_turn" });
      else api.endStdout();
      return true;
    }), { deps: { turnTimeoutMs: 1_000, reap: async () => { reaped = true; } } });
    expect(reaped).toBe(true);
    expect(h.removed).toBe(true);
    expect(terminal(h)).toEqual(valid ? [{ type: "done" }] : [expect.objectContaining({
      code: "agy_acp_protocol", message: expect.stringContaining("stdout ended before answering"),
    })]);
  });

  test.each([
    ["gemini-3.8-flash", "GPT-5", "gemini-3.8-flash", false],
    ["gpt-5", "Gemini 3.8 Flash", "gemini-3.8-flash", false],
    ["openai/gpt-4o", "Claude Opus 5.5", "claude-opus-5-5", false],
    ["gemini-a/claude-x", "Gemini A", "gemini-a", false],
    ["provider/gpt-5/claude-x", "Claude X", "claude-x", false],
    ["gemini-3.8-flash", "Claude Opus 5.5", "claude-opus-5-5", false],
    ["claude-opus-5-5", "Gemini 3.8 Flash", "claude-opus-5-5", false],
    ["claude-opus-5-5", "Claude Opus 5.5", "claude-opus-5-5", true],
    ["opaque-claude", "Claude Opus 5.5", "claude-opus-5-5", true],
    ["gemini-3.8-flash", "Recommended", "gemini-3.8-flash", true],
    ["opaque", "Gemini 3.8 Flash", "gemini-3.8-flash", true],
  ] as const)("requires consistent Gemini/Claude evidence for %s / %s (%s)", async (value, name, modelId, allowed) => {
    const h = await run(script(undefined, { initial: [modelOption(value, [], { options: [{ value, name }] })] }), { parsed: parsed({ modelId }) });
    expect(methods(h).includes("session/prompt")).toBe(allowed);
    expect(terminal(h)).toEqual(allowed ? [{ type: "done" }] : [expect.objectContaining({ code: "agy_acp_model_not_offered" })]);
  });

  test.each(["success", "failure"])("Windows requires a private workspace ACL before spawning (%s)", async outcome => {
    const root = mkdtempSync(join(tmpdir(), "ocx-agy-acl-test-"));
    const calls: string[] = [];
    const platform = spyOn(windowsAcl, "windowsSecretAclApplies").mockReturnValue(true);
    const harden = spyOn(windowsAcl, "hardenSecretDirAsync").mockImplementation(async (dir, options) => {
      calls.push("acl");
      expect(options.required).toBe(true);
      expect(existsSync(dir)).toBe(true);
      expect(existsSync(join(dir, ".tmp"))).toBe(false);
      if (outcome === "failure") throw new Error("mock icacls failure");
      return { ok: true };
    });
    const forget = spyOn(windowsAcl, "forgetEphemeralSecretDir").mockImplementation(dir => {
      expect(existsSync(dir)).toBe(false);
      calls.push("forget");
    });
    try {
      const h = await run(script(), {
        deps: { createWorkspace: () => createTurnWorkspace(join(root, "home"), root) },
        beforeRun: () => { calls.push("spawn"); },
      });
      expect(calls).toEqual(outcome === "success" ? ["acl", "spawn", "forget"] : ["acl", "forget"]);
      if (outcome === "success") {
        expect(terminal(h)).toEqual([{ type: "done" }]);
      } else {
        expect(h.spawned).toBe(0);
        expect(errorCode(h)).toBe("agy_acp_unavailable");
      }
      expect(readdirSync(root)).toEqual([]);
    } finally {
      harden.mockRestore();
      forget.mockRestore();
      platform.mockRestore();
      removeTreeWithRetry(root);
    }
  });

  test("workspace removal failure is reported with fixed text after reaping", async () => {
    const root = mkdtempSync(join(tmpdir(), "ocx-agy-acp-remove-failed-"));
    const workspace = await createTurnWorkspace(join(root, "home"), root);
    const remove = spyOn(fsPromises, "rm").mockRejectedValue(new Error("fixture-private-path"));
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    let reaped = false;
    try {
      const h = await run(script(), { deps: {
        createWorkspace: async () => workspace, reap: async () => { reaped = true; },
      } });
      expect(reaped).toBe(true);
      expect(terminal(h)).toEqual([expect.objectContaining({
        type: "error", status: 502, message: "Antigravity ACP could not remove its private workspace.",
      })]);
      expect(existsSync(workspace.dir)).toBe(true);
      expect(warn.mock.calls).toEqual([["Antigravity ACP could not remove its private workspace."]]);
    } finally {
      warn.mockRestore();
      remove.mockRestore();
      await workspace.remove();
      removeTreeWithRetry(root);
    }
  });

  const identityChanges = process.platform === "win32" ? ["unchanged", "replacement"] : ["unchanged", "replacement", "symlink retarget"];
  test.each(identityChanges)("checks the executable again after workspace setup (%s)", async change => {
    const root = mkdtempSync(join(tmpdir(), "ocx-agy-turn-identity-"));
    const bin = join(root, "agy");
    const replacement = join(root, "replacement");
    const stamp = new Date("2025-01-01T00:00:00Z");
    for (const file of [bin, replacement]) {
      writeFileSync(file, "fixture");
      utimesSync(file, stamp, stamp);
    }
    const original = statSync(bin);
    const originalPath = realpathSync(bin);
    const replacementPath = realpathSync(replacement);
    const link = join(root, "override");
    let workspaces = 0;
    let removed = 0;
    const spawns: [string, string][] = [];
    try {
      if (change === "symlink retarget") symlinkSync(bin, link);
      const h = await run(script(), { deps: {
        resolveBinary: () => change === "symlink retarget" ? link : bin, probeVersion: undefined,
        createWorkspace: async () => {
          if (++workspaces === 2) {
            if (change === "replacement") renameSync(replacement, bin);
            if (change === "symlink retarget") {
              const newLink = join(root, "override-next");
              symlinkSync(replacement, newLink);
              renameSync(newLink, link);
            }
          }
          return { dir: root, tmp: root, remove: async () => { removed++; } };
        },
        spawn: (target, args) => {
          spawns.push([target, args[0]!]);
          const child = new FakeChild();
          if (args[0] === "--version") {
            queueMicrotask(() => {
              child.stdout.end(statSync(target).ino === original.ino ? "1.5.3" : "1.5.2");
              child.emit("close", 0);
            });
          } else script()(child, []);
          return child;
        },
      } });
      expect(spawns).toEqual([
        [originalPath, "--version"],
        [change === "symlink retarget" ? replacementPath : originalPath, change === "unchanged" ? "acp" : "--version"],
      ]);
      expect(removed).toBe(workspaces);
      expect(terminal(h)).toEqual(change === "unchanged"
        ? [{ type: "done" }]
        : [expect.objectContaining({ code: "agy_acp_unavailable", message: expect.stringContaining("1.5.2") })]);
    } finally {
      removeTreeWithRetry(root);
    }
  });

  test("abort during workspace creation removes it without starting the turn", async () => {
    const abort = new AbortController();
    let removed = false;
    const h = await run(script(), { abort, deps: {
      createWorkspace: async () => {
        abort.abort();
        return { dir: tmpdir(), tmp: tmpdir(), remove: async () => { removed = true; } };
      },
    } });
    expect(h.spawned).toBe(0);
    expect(h.events).toEqual([]);
    expect(removed).toBe(true);
  });

  test.each([true, false])("nonzero version probe exit uses tree confirmation before workspace removal (%s)", async confirmed => {
    const calls: string[] = [];
    const h = await run(script(), {
      deps: {
        probeVersion: undefined,
        spawn: (_binary, args) => {
          expect(args).toEqual(["--version"]);
          const child = new FakeChild();
          queueMicrotask(() => {
            child.stdout.end("1.5.3\n");
            child.exitCode = 7;
            child.emit("close", 7);
          });
          return child as unknown as AgyAcpChild;
        },
        reap: async child => {
          expect(child.exitCode).toBe(7);
          calls.push("reap");
          if (!confirmed) throw new AgyAcpTreeCleanupError();
        },
        createWorkspace: async () => ({
          dir: "/tmp/probe-test", tmp: "/tmp/probe-test/.tmp", remove: async () => { calls.push("remove"); },
        }),
      },
    });
    expect(errorCode(h)).toBe("agy_acp_unavailable");
    expect(calls).toEqual(confirmed ? ["reap", "remove"] : ["reap"]);
  });

  test.each([
    ["probe", "ENOENT", false], ["turn", "ENOENT", false],
    ["probe", "EACCES", false], ["turn", "EACCES", false],
    ["probe", "EMFILE", true], ["turn", "EMFILE", true],
  ] as const)("deferred %s spawn error %s removes the unused workspace", async (phase, code, noPipes) => {
    let warned = false;
    let observedHandler = false;
    const h = await run(script(), {
      deps: {
        ...(phase === "probe" ? { probeVersion: undefined } : {}),
        spawn: () => {
          const child = new FakeChild();
          child.pid = undefined;
          // Catch an otherwise unhandled event on the old implementation and assert listener ownership below.
          child.on("error", () => {});
          if (noPipes) Object.assign(child, { stdin: null, stdout: null, stderr: null });
          queueMicrotask(() => {
            observedHandler = child.listenerCount("error") > 1;
            child.emit("error", Object.assign(new Error("fixture spawn failure"), { code }));
          });
          return child as unknown as AgyAcpChild;
        },
        reap: child => reapProcessTree(child, {
          graceMs: 0, reapTimeoutMs: 1000, platform: "win32", warnTreeFailure: () => { warned = true; },
        }),
      },
    });
    expect(h.removed).toBe(true);
    expect(observedHandler).toBe(true);
    expect(warned).toBe(false);
    expect(errorCode(h)).toBe("agy_acp_unavailable");
  });

  test.each(["win32", "linux"] as const)("a valid version probe retains its workspace when cleanup is unconfirmed on %s", async platform => {
    const calls: string[] = [];
    const h = await run(script(), {
      deps: {
        probeVersion: undefined,
        spawn: (_binary, args) => {
          const child = new FakeChild();
          if (args[0] === "--version") {
            queueMicrotask(() => {
              child.stdout.end("1.5.3\n");
              child.exitCode = 0;
              child.emit("close", 0);
            });
          } else {
            calls.push("turn");
            script()(child, []);
          }
          return child as unknown as AgyAcpChild;
        },
        reap: child => reapProcessTree(child, {
          graceMs: 0, reapTimeoutMs: 1_000, platform,
          signalGroup: () => { throw Object.assign(new Error("fixture group permission denied"), { code: "EPERM" }); },
          warnTreeFailure: () => { calls.push("warning"); },
          killWindowsTree: (_pid, done) => {
            (child as unknown as FakeChild).emit("close", 1);
            done(true);
          },
        }),
        createWorkspace: async () => {
          const name = calls.length ? "turn" : "probe";
          return { dir: "/tmp/" + name, tmp: "/tmp/" + name + "/.tmp", remove: async () => { calls.push("remove " + name); } };
        },
      },
    });
    expect(calls).toEqual(platform === "win32" ? ["warning", "turn", "remove turn"] : ["warning"]);
    if (platform === "win32") expect(terminal(h)).toEqual([{ type: "done" }]);
    else expect(errorCode(h)).toBe("agy_acp_unavailable");
  });

  test.each(["signal failure", "deadline"])("POSIX retains the workspace when tree cleanup is unconfirmed (%s)", async outcome => {
    const signals: (NodeJS.Signals | 0)[] = [];
    let warnings = 0;
    const h = await run(script((frame, api) => {
      if (frame.method !== "session/prompt") return;
      api.exit(1);
      return true;
    }), {
      deps: {
        reap: child => reapProcessTree(child, {
          graceMs: 0, reapTimeoutMs: 30, platform: "linux",
          warnTreeFailure: () => { warnings++; },
          signalGroup: (_pid, signal) => {
            signals.push(signal);
            if (signal === "SIGKILL" && outcome === "signal failure") throw Object.assign(new Error(), { code: "EPERM" });
          },
        }),
      },
    });
    expect(signals).toContain("SIGKILL");
    if (outcome === "deadline") expect(signals).toContain(0);
    expect(warnings).toBe(1);
    expect(h.removed).toBe(false);
    expect(terminal(h)).toEqual([expect.objectContaining({
      type: "error", status: 502, message: "Antigravity ACP could not confirm POSIX process tree cleanup.",
    })]);
  });

  test("redacts whole credentials in answer deltas and flushes the final tail", async () => {
    const h = await run(script((frame, api) => {
      if (frame.method !== "session/prompt") return;
      for (const text of [adminShape, sessionShape, dataKeyShape, workspaceTokenShape, catalogShape, "sk-" + "d".repeat(20)]) {
        api.notify({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: text + " " } });
      }
      api.reply(frame.id, { stopReason: "end_turn" });
      return true;
    }));
    expect(h.events.flatMap(event => event.type === "text_delta" ? [event.text] : []).join("") === "[REDACTED] ".repeat(6)).toBe(true);
    expect(h.events.at(-1)).toEqual({ type: "done" });
  });

  test("redacts split credentials independently in answer and reasoning deltas", async () => {
    const answerPrefix = "ordinary output ".repeat(100);
    const h = await run(script((frame, api) => {
      if (frame.method !== "session/prompt") return;
      const answer = (text: string) => api.notify({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
      const thought = (text: string) => api.notify({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text } });
      answer(answerPrefix + adminShape.slice(0, 5));
      thought(dataKeyShape.slice(0, -3));
      answer(adminShape.slice(5) + " " + catalogShape.slice(0, 20));
      answer(catalogShape.slice(20) + " done.");
      thought(dataKeyShape.slice(-3) + " " + "sk-" + "e".repeat(2));
      thought("e".repeat(20) + " " + workspaceTokenShape.slice(0, 4));
      thought(workspaceTokenShape.slice(4) + " done.");
      api.reply(frame.id, { stopReason: "end_turn" });
      return true;
    }));
    expect(h.events.flatMap(event => event.type === "text_delta" ? [event.text] : []).join("")).toBe(answerPrefix + "[REDACTED] [REDACTED] done.");
    expect(h.events.flatMap(event => event.type === "thinking_delta" ? [event.thinking] : []).join("") === "[REDACTED] [REDACTED] [REDACTED] done.").toBe(true);
  });

  test("preserves ordinary code and prose across the buffering boundary", async () => {
    const example = 'Authorization: required for write requests.\nconst headers = { "Authorization": "run the setup first" };\n'
      + 'About refresh_token:\nCreate one in settings.\n'
      + 'const token = process.env.OPENAI_API_KEY; // ocx_admin_…\n' + "x".repeat(1500) + "😺";
    const h = await run(script((frame, api) => {
      if (frame.method !== "session/prompt") return;
      for (const text of [example.slice(0, -1), example.slice(-1), "\nordinary prose"]) {
        api.notify({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
      }
      api.reply(frame.id, { stopReason: "end_turn" });
      return true;
    }));
    expect(h.events.flatMap(event => event.type === "text_delta" ? [event.text] : []).join("")).toBe(example + "\nordinary prose");
  });

  test.each([
    ["answer", "single LF frame", ["\n"]],
    ["answer", "split CRLF frames", [" \r", "\n\t"]],
    ["thought", "single LF frame", ["\n"]],
    ["thought", "split CRLF frames", [" \r", "\n\t"]],
    ["answer", "long separator", ["\n", " ".repeat(1300)]],
  ] as const)("redacts multiline JSON credentials in %s (%s)", async (channel, framing, separator) => {
    const key = '{"refresh_token":';
    const value = '"fixture.opaque-value"}';
    const sessionUpdate = channel === "answer" ? "agent_message_chunk" : "agent_thought_chunk";
    const h = await run(script((frame, api) => {
      if (frame.method !== "session/prompt") return;
      const parts = [key, ...separator, value];
      for (const text of framing === "single LF frame" ? [parts.join("")] : parts) {
        api.notify({ sessionUpdate, content: { type: "text", text } });
      }
      api.reply(frame.id, { stopReason: "end_turn" });
      return true;
    }));
    const output = h.events.flatMap(event => {
      if (channel === "answer" && event.type === "text_delta") return [event.text];
      if (channel === "thought" && event.type === "thinking_delta") return [event.thinking];
      return [];
    }).join("");
    expect(output === key + separator.join("") + '"[REDACTED]"}').toBe(true);
    expect(h.events.at(-1)).toEqual({ type: "done" });
  });

  test.each(["agent_message_chunk", "agent_thought_chunk"] as const)(
    "redacts a split JSON OAuth key and separator in %s",
    async sessionUpdate => {
      const key = '{"refresh_token"';
      const whitespace = " ".repeat(65);
      const h = await run(script((frame, api) => {
        if (frame.method !== "session/prompt") return;
        for (const text of [key, " \r", "\n", whitespace, "\t", ":", "\r", '\n "fixture.', 'opaque-value"}']) {
          api.notify({ sessionUpdate, content: { type: "text", text } });
        }
        api.reply(frame.id, { stopReason: "end_turn" });
        return true;
      }));
      const output = h.events.flatMap(event => {
        if (sessionUpdate === "agent_message_chunk" && event.type === "text_delta") return [event.text];
        if (sessionUpdate === "agent_thought_chunk" && event.type === "thinking_delta") return [event.thinking];
        return [];
      }).join("");
      expect(output === key + " \r\n" + whitespace + '\t:\r\n "[REDACTED]"}').toBe(true);
      expect(h.events).toContainEqual({ type: "heartbeat" });
      expect(h.events.at(-1)).toEqual({ type: "done" });
    },
  );

  test.each([
    ["answer", "single frame"],
    ["answer", "split frames"],
    ["thought", "single frame"],
    ["thought", "split frames"],
  ] as const)("redacts overlapping OAuth and Bearer credentials in %s (%s)", async (channel, framing) => {
    const sessionUpdate = channel === "answer" ? "agent_message_chunk" : "agent_thought_chunk";
    const parts = [
      "Authorization: Bearer ", `${adminShape}; access_token=${sessionShape}; `,
      ...[adminShape, sessionShape, catalogShape].flatMap(credential => ["access_to", `ken=Bearer ${credential}; `]),
      "done.",
    ];
    const h = await run(script((frame, api) => {
      if (frame.method !== "session/prompt") return;
      for (const text of framing === "single frame" ? [parts.join("")] : parts) {
        api.notify({ sessionUpdate, content: { type: "text", text } });
      }
      api.reply(frame.id, { stopReason: "end_turn" });
      return true;
    }));
    const output = h.events.flatMap(event => {
      if (channel === "answer" && event.type === "text_delta") return [event.text];
      if (channel === "thought" && event.type === "thinking_delta") return [event.thinking];
      return [];
    }).join("");
    const expected = "Authorization: Bearer [REDACTED]; access_token=[REDACTED]; "
      + "access_token=[REDACTED] [REDACTED]; ".repeat(3) + "done.";
    expect(output === expected).toBe(true);
    expect(h.events.at(-1)).toEqual({ type: "done" });
  });

  test.each([100, 7_000])("masks long JWT and Bearer values across batches with ACP chunks of %d characters", async chunkSize => {
    const jwtShape = "eyJ" + "h".repeat(12) + "." + "p".repeat(2500) + "." + "s".repeat(20);
    const bearerShape = "Authorization: Bearer " + "z".repeat(2500) + "==";
    const input = jwtShape + "\n" + bearerShape + "\nfinished.";
    const h = await run(script((frame, api) => {
      if (frame.method !== "session/prompt") return;
      for (let offset = 0; offset < input.length; offset += chunkSize) {
        api.notify({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: input.slice(offset, offset + chunkSize) } });
      }
      api.reply(frame.id, { stopReason: "end_turn" });
      return true;
    }));
    const output = h.events.flatMap(event => event.type === "text_delta" ? [event.text] : []).join("");
    expect(output === "[REDACTED]\nAuthorization: Bearer [REDACTED]\nfinished.").toBe(true);
  });

  test.each(["embedded", "standalone"])("redaction retains lexical context at the drain boundary (%s)", async mode => {
    const prefix = "x".repeat(511) + (mode === "embedded" ? "_" : " ");
    const key = "sk-" + "m".repeat(20);
    const suffix = " " + "z".repeat(1024 - 512 - key.length - 1);
    const h = await run(script((frame, api) => {
      if (frame.method !== "session/prompt") return;
      api.notify({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: prefix + key + suffix } });
      api.reply(frame.id, { stopReason: "end_turn" });
      return true;
    }));
    const text = h.events.flatMap(event => event.type === "text_delta" ? [event.text] : []).join("");
    expect(text === prefix + (mode === "embedded" ? key : "[REDACTED]") + suffix).toBe(true);
  });

  test("selection errors never interpolate credential-shaped option identifiers", async () => {
    const model = modelOption("gemini-3.8-flash", ["gemini-3.8-flash", "gemini-" + dataKeyShape]);
    const thought = thoughtOption("low", ["low", sessionShape]);
    const agent = script(undefined, { initial: [model, thought] });
    const modelError = await run(agent, { parsed: parsed({ modelId: "gemini-" + adminShape }) });
    const thoughtError = await run(agent, { parsed: parsed({}, "max") });
    expect(terminal(modelError)[0]).toMatchObject({ message: "The requested model is not offered by this Antigravity CLI." });
    expect(terminal(thoughtError)[0]).toMatchObject({ message: "The requested reasoning effort is not offered by this Antigravity CLI." });
  });

  test.each(["leader exited", "taskkill failed", "taskkill timed out"])(
    "Windows retains the workspace and fails the turn when %s",
    async outcome => {
      let treeKills = 0;
      let warnings = 0;
      const h = await run(script((frame, api) => {
        if (frame.method !== "session/prompt" || outcome !== "leader exited") return;
        api.exit(0);
        return true;
      }), {
        deps: {
          reap: child => reapProcessTree(child, {
            graceMs: 0, reapTimeoutMs: 10, platform: "win32",
            killWindowsTree: (_pid, complete) => {
              treeKills++;
              if (outcome === "taskkill failed") complete(false);
            },
            warnTreeFailure: () => { warnings++; },
          }),
        },
      });
      expect(h.removed).toBe(false);
      expect(terminal(h)).toEqual([expect.objectContaining({
        type: "error", status: 502, message: expect.stringContaining("could not confirm Windows process tree cleanup"),
      })]);
      expect(treeKills).toBe(outcome === "leader exited" ? 0 : 1);
      expect(warnings).toBe(1);
    },
  );

  test("Windows removes the workspace and completes the turn after taskkill and leader closure", async () => {
    const h = await run(script(), {
      deps: {
        reap: child => reapProcessTree(child, {
          graceMs: 0, reapTimeoutMs: 1_000, platform: "win32",
          killWindowsTree: (_pid, complete) => {
            (child as unknown as FakeChild).emit("close", 1);
            complete(true);
          },
        }),
      },
    });
    expect(h.removed).toBe(true);
    expect(terminal(h)).toEqual([expect.objectContaining({ type: "done" })]);
  });

  test("one shared send allowance admits exactly one prompt across attempts", async () => {
    const budget = createRequestExecutionBudget({
      maxTotalModelSends: 1, baseSendAllowance: 1, finalRecoveryAllowance: 0,
      maxAlternateTargetSends: 0, maxTargetTransitions: 0,
    });
    const steps: string[] = [];
    const agent = script(frame => {
      if (frame.method === "session/prompt") steps.push("prompt");
    });
    const sendAccounting: Pick<IncomingMeta, "sendBudget" | "beforePhysicalSend" | "onPhysicalSend"> = {
      sendBudget: budget,
      beforePhysicalSend: () => { steps.push("fence"); },
      onPhysicalSend: ({ ordinal }) => { steps.push(`reported ${ordinal}`); },
    };

    const first = await run(agent, { sendAccounting });
    expect(terminal(first)[0]?.type).toBe("done");
    expect(steps).toEqual(["fence", "reported 1", "prompt"]);
    await expect(run(agent, { sendAccounting })).rejects.toBeInstanceOf(SendBudgetExhaustedError);
    expect(steps).toEqual(["fence", "reported 1", "prompt"]);
    expect(budget.used).toBe(1);
    expect(createAgyAcpAdapter(provider).reportsPhysicalSends).toBe(true);
  });

  test("a denied prompt owns the terminal before another ACP frame in the chunk", async () => {
    const budget = createRequestExecutionBudget({
      maxTotalModelSends: 1, baseSendAllowance: 1, finalRecoveryAllowance: 0,
      maxAlternateTargetSends: 0, maxTargetTransitions: 0,
    });
    const reserved = budget.reserveDispatch({ sendClass: "initial", targetKey: "agy" });
    if (!reserved.allowed || !reserved.permit.use()) throw new Error("test must spend the allowance");

    const sent: string[] = [];
    const sendAccounting = { sendBudget: budget, onPhysicalSend: () => { sent.push("reported"); } };
    await expect(run(script((frame, _api, state) => {
      if (frame.method === "session/prompt") sent.push("prompt");
      if (frame.method !== "session/new") return;
      return true;
    }), {
      sendAccounting,
      beforeRun: child => {
        child.stdin.on("data", (chunk: Buffer) => {
          const frame = JSON.parse(chunk.toString()) as Frame;
          if (frame.method !== "session/new") return;
          child.stdout.write([
            JSON.stringify({ jsonrpc: "2.0", id: frame.id, result: { sessionId: "s1", configOptions: [modelOption("gemini-3.8-flash", OFFERED)] } }),
            JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s1", update: { sessionUpdate: "config_option_update", configOptions: [] } } }),
            "",
          ].join("\n"));
        });
      },
    })).rejects.toBeInstanceOf(SendBudgetExhaustedError);
    expect(sent).toEqual([]);
  });

  test("failed Windows cleanup preserves send-budget refusal and retains the workspace", async () => {
    const budget = createRequestExecutionBudget({
      maxTotalModelSends: 1, baseSendAllowance: 1, finalRecoveryAllowance: 0,
      maxAlternateTargetSends: 0, maxTargetTransitions: 0,
    });
    const spent = budget.reserveDispatch({ sendClass: "initial", targetKey: "agy" });
    if (!spent.allowed || !spent.permit.use()) throw new Error("test must spend the allowance");
    const removed = { value: false };
    const sent: string[] = [];
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      await expect(run(script(frame => { if (frame.method === "session/prompt") sent.push("prompt"); }), {
        sendAccounting: { sendBudget: budget, onPhysicalSend: () => { sent.push("reported"); } },
        deps: {
          createWorkspace: async () => ({
            dir: "/fixture/workspace", tmp: "/fixture/workspace/.tmp", remove: async () => { removed.value = true; },
          }),
          reap: child => reapProcessTree(child, {
            graceMs: 0, reapTimeoutMs: 1000, platform: "win32", killWindowsTree: (_pid, done) => done(false),
          }),
        },
      })).rejects.toBeInstanceOf(SendBudgetExhaustedError);
      expect(removed.value).toBe(false);
      expect(sent).toEqual([]);
      expect(warn.mock.calls).toEqual([["Antigravity ACP could not confirm Windows process tree cleanup."]]);
    } finally {
      warn.mockRestore();
    }
  });

  test("a permit that refuses dispatch is released without a prompt or a send report", async () => {
    const budget = createRequestExecutionBudget();
    let released = false;
    budget.reserveDispatch = () => ({
      allowed: true,
      permit: { sendClass: "transient", use: () => false, assumeCharge: () => false, release: () => { released = true; } },
    });
    const sent: string[] = [];
    const agent = script(frame => { if (frame.method === "session/prompt") sent.push("prompt"); });
    await expect(run(agent, { sendAccounting: {
      sendBudget: budget,
      onPhysicalSend: () => { sent.push("reported"); },
    } })).rejects.toBeInstanceOf(SendBudgetExhaustedError);
    expect(released).toBe(true);
    expect(sent).toEqual([]);
  });
  test.each([false, true])("prompt input errors reap the child from the stdout callback (description available: %s)", async withDescription => {
    let escaped = false;
    let reaped = false;
    let sentPrompt = false;
    let preparingPrompt = false;
    const agent = script((frame, api, state) => {
      if (frame.method === "session/prompt") sentPrompt = true;
      if (frame.method !== "session/new") return;
      preparingPrompt = true; // Image fitting inspects content before spawning the child.
      queueMicrotask(() => {
        try {
          api.reply(frame.id, { sessionId: "s1", configOptions: state.config });
        } catch {
          escaped = true;
          api.exit(1);
        }
      });
      return true;
    });
    await expect(run(agent, {
      parsed: parsed({ context: { messages: [{
        role: "user", get content(): string { if (!preparingPrompt) return "hi there"; throw new RangeError("fixture serialization failure"); },
      }] } }),
      describeAgyPromptImages: withDescription ? async () => { throw new Error("unexpected description call"); } : undefined,
      deps: { reap: async () => { reaped = true; } },
    })).rejects.toBeInstanceOf(RangeError);
    expect({ escaped, reaped, sentPrompt }).toEqual({ escaped: false, reaped: true, sentPrompt: false });
  });

  test.each([0, 1])("completed lines respect the frame byte limit across reads (+%d)", async extra => {
    let child!: FakeChild;
    const h = await run(script((frame, _api) => {
      if (frame.method !== "session/prompt") return;
      const reply = JSON.stringify({ jsonrpc: "2.0", id: frame.id, result: { stopReason: "end_turn" } });
      const line = reply.padStart(MAX_ACP_LINE_BYTES + extra);
      child.stdout.write(line.slice(0, -1));
      child.stdout.write(line.slice(-1) + "\n");
      return true;
    }), { beforeRun: spawned => { child = spawned; } });
    expect(terminal(h)).toEqual(extra
      ? [expect.objectContaining({ type: "error", code: "agy_acp_protocol", message: expect.stringContaining("frame over the line limit") })]
      : [{ type: "done" }]);
  });

  test("a local interactive turn: initialize, session/new in the private workspace, prompt, one done", async () => {
    const original = process.env.OPENCODEX_ADMIN_AUTH_TOKEN;
    let h: Harness;
    try {
      process.env.OPENCODEX_ADMIN_AUTH_TOKEN = "admin-secret-should-not-leak";
      h = await run(script());
    } finally {
      if (original === undefined) delete process.env.OPENCODEX_ADMIN_AUTH_TOKEN;
      else process.env.OPENCODEX_ADMIN_AUTH_TOKEN = original;
    }
    expect(methods(h)).toEqual(["initialize", "session/new", "session/prompt"]);
    expect(h.sent[0]!.params).toMatchObject({ protocolVersion: 1, clientCapabilities: {} });
    expect(h.sent[1]!.params).toEqual({ cwd: "/tmp/ocx-agy-acp-test", mcpServers: [],
      _meta: { antigravity: { disabledTools: ["schedule", ...AGY_CLIENT_TOOL_DISABLED_BUILTINS] } } });
    // Safe thinking text precedes the answer, and the pending suffix flushes before done.
    expect(h.events).toEqual([
      { type: "thinking_delta", thinking: "thinking" },
      { type: "text_delta", text: "hell" },
      { type: "text_delta", text: "o" },
      { type: "done" },
    ]);
    expect(h.args).toEqual([...AGY_ACP_ARGS]);
    expect(h.args).toContain("--sandbox");
    expect(h.args.join(" ")).not.toMatch(/dangerously|add-dir|--agent|--login/);
    expect(h.cwd).toBe("/tmp/ocx-agy-acp-test");
    expect(h.env.TMPDIR).toBe("/tmp/ocx-agy-acp-test/.tmp");
    expect(Object.values(h.env).join("\n")).not.toContain("admin-secret-should-not-leak");
    expect(h.removed).toBe(true);
  });

  test("agy forwards only proxy settings, preserves bypasses and uses ALL_PROXY only for missing schemes", () => {
    const env = agyChildEnv(undefined, { https_proxy: "http://localhost:8801", ALL_PROXY: "socks5://localhost:8802",
      no_proxy: "localhost,.example.org", OPENCODEX_ADMIN_AUTH_TOKEN: "excluded" });
    expect(env.https_proxy).toBe("http://localhost:8801");
    expect(env.HTTPS_PROXY).toBeUndefined();
    expect(env.HTTP_PROXY).toBe(env.ALL_PROXY);
    expect(env.no_proxy).toBe("localhost,.example.org,127.0.0.1,::1");
    expect(env.OPENCODEX_ADMIN_AUTH_TOKEN).toBeUndefined();
    const direct = agyChildEnv(undefined, {});
    expect(direct.HTTPS_PROXY).toBeUndefined(); expect(direct.HTTP_PROXY).toBeUndefined();
  });

  test("the spawned ACP child falls back past a blank scheme proxy and receives the bypass list", async () => {
    const keys = ["HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy", "NO_PROXY", "no_proxy"];
    const saved = keys.map(key => process.env[key]);
    const proxy = "http://127.0.0.1:8802";
    try {
      for (const key of keys) delete process.env[key];
      process.env.HTTPS_PROXY = "  ";
      process.env.ALL_PROXY = ` ${proxy} `;
      process.env.NO_PROXY = "localhost,.example.org";
      const h = await run(script());
      expect(terminal(h)).toMatchObject([{ type: "done" }]);
      expect(h.env.HTTPS_PROXY).toBe(proxy);
      expect(h.env.NO_PROXY).toBe("localhost,.example.org,127.0.0.1,::1");
    } finally {
      for (const key of keys) delete process.env[key];
      keys.forEach((key, i) => { if (saved[i] !== undefined) process.env[key] = saved[i]; });
    }
  });

  test("refuses an unsupported effort before starting ACP", async () => {
    const h = await run(script(), { parsed: parsed({}, "constructor") });
    expect(h.spawned).toBe(0);
    expect(errorCode(h)).toBe("agy_acp_effort_not_offered");
  });

  test.each(["Low", "High"])("checks the label for an opaque thinking selector in the replacement snapshot (%s)", async label => {
    const initial = [modelOption("gemini-3.8-flash", OFFERED), {
      ...thoughtOption("t2"), options: [{ value: "t1", name: "Low" }, { value: "t2", name: "High" }],
    }];
    const h = await run(script((frame, api) => {
      if (frame.method !== "session/set_config_option") return;
      api.reply(frame.id, { configOptions: [initial[0], {
        ...initial[1], currentValue: "t1", options: [{ value: "t1", name: label }],
      }] });
      return true;
    }, { initial }), { parsed: parsed({}, "low") });
    expect(methods(h).includes("session/prompt")).toBe(label === "Low");
    expect(terminal(h)).toEqual(label === "Low"
      ? [{ type: "done" }]
      : [expect.objectContaining({ code: "agy_acp_protocol" })]);
  });

  test("updates from other sessions cannot replace the active model or contribute text", async () => {
    const h = await run(script((frame, api) => {
      if (frame.method !== "session/prompt") return;
      api.notify({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "unrelated" } }, "other");
      api.notify({ sessionUpdate: "config_option_update", configOptions: [] }, "other");
      api.notify({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "active" } });
      api.reply(frame.id, { stopReason: "end_turn" });
      return true;
    }));
    expect(h.events.filter(event => event.type === "text_delta")).toEqual([{ type: "text_delta", text: "active" }]);
    expect(terminal(h)).toEqual([{ type: "done" }]);
  });

  test("system text travels on session/new only when the CLI advertises it, never twice", async () => {
    const withCap = await run(script(undefined, { systemPrompt: true }));
    expect(withCap.sent[1]!.params.systemPrompt).toEqual({ mode: "append", content: [{ type: "text",
      text: expect.stringContaining("be brief\n\nDo not use the Antigravity CLI") }] });
    expect(withCap.sent.find(f => f.method === "session/prompt")!.params.prompt).toEqual([
      { type: "text", text: expect.stringContaining("No client tools are available for this turn.") },
      { type: "text", text: "[User]\nhi there" },
    ]);
    const without = await run(script());
    expect(without.sent[1]!.params.systemPrompt).toBeUndefined();
    expect(without.sent.find(f => f.method === "session/prompt")!.params.prompt).toEqual([
      { type: "text", text: expect.stringContaining("No client tools are available for this turn.") },
      { type: "text", text: "[System]\nbe brief\n\n[User]\nhi there" },
    ]);
  });

  test("a different requested Gemini model is set first, acknowledged, then exactly one prompt", async () => {
    const h = await run(script(), { parsed: parsed({ modelId: "antigravity-acp/gemini-4-argon" }) });
    expect(methods(h)).toEqual(["initialize", "session/new", "session/set_config_option", "session/prompt"]);
    expect(h.sent[2]!.params).toEqual({ sessionId: "s1", configId: "model", value: "gemini-4-argon" });
    expect(terminal(h)).toEqual([{ type: "done" }]);
  });

  test("a wrong-model acknowledgement fails closed before any prompt", async () => {
    const h = await run(script((frame, api, state) => {
      if (frame.method !== "session/set_config_option") return;
      api.reply(frame.id, { configOptions: state.config });
      return true;
    }), { parsed: parsed({ modelId: "gemini-4-argon" }) });
    expect(methods(h)).not.toContain("session/prompt");
    expect(errorCode(h)).toBe("agy_acp_model_unproven");
  });

  test("a thinking-level reply cannot reuse the opaque model ID for another Gemini model", async () => {
    const initial = [{ ...modelOption("g1", []), options: [{ value: "g1", name: "Gemini 3.8 Flash" }] }, thoughtOption("high")];
    const h = await run(script((frame, api) => {
      if (frame.method !== "session/set_config_option") return;
      api.reply(frame.id, { configOptions: [
        { ...initial[0], options: [{ value: "g1", name: "Gemini 4 Argon" }] }, thoughtOption("low"),
      ] });
      return true;
    }, { initial }), { parsed: parsed({}, "low") });
    expect(methods(h)).not.toContain("session/prompt");
    expect(errorCode(h)).toBe("agy_acp_model_unproven");
  });

  test("grouped values and a category-less model selector are matched by value", async () => {
    const grouped = { id: "model", name: "Model", type: "select", currentValue: "g-flash", options: [
      { group: "fast", name: "Fast", options: [{ value: "g-flash", name: "Gemini 3.8 Flash" }] },
      { group: "deep", name: "Deep", options: [{ value: "g-argon", name: "Gemini 4 Argon" }] },
    ] };
    const h = await run(script(undefined, { initial: [grouped] }), { parsed: parsed({ modelId: "gemini-4-argon" }) });
    expect(h.sent[2]!.params).toEqual({ sessionId: "s1", configId: "model", value: "g-argon" });
    expect(terminal(h)).toEqual([{ type: "done" }]);
  });

  test("Gemini and Claude only: an unsupported model request never spawns, Claude succeeds, and an unoffered model returns a fixed error", async () => {
    const gpt = await run(script(), { parsed: parsed({ modelId: "gpt-5" }) });
    expect(gpt.spawned).toBe(0);
    expect(errorCode(gpt)).toBe("agy_acp_model_not_gemini");
    const claude = await run(
      script(undefined, { initial: [modelOption("gemini-3.8-flash", OFFERED)] }),
      { parsed: parsed({ modelId: "claude-opus-5-5" }) },
    );
    expect(claude.sent[2]!.params).toEqual({ sessionId: "s1", configId: "model", value: "claude-opus-5-5" });
    expect(terminal(claude)).toEqual([{ type: "done" }]);
    const missing = await run(script(), { parsed: parsed({ modelId: "gemini-9-ultra" }) });
    const error = terminal(missing)[0] as { status: number; code: string; message: string };
    expect(error).toMatchObject({ status: 400, code: "agy_acp_model_not_offered" });
    expect(error.message).toBe("The requested model is not offered by this Antigravity CLI.");
    expect(methods(missing)).not.toContain("session/prompt");
  });

  test("the CLI's default is never used when another model is requested", async () => {
    const h = await run(script(undefined, { initial: [modelOption("claude-opus-5-5", OFFERED)] }));
    // The requested Gemini model is selected instead, then proved.
    expect(h.sent[2]!.params.value).toBe("gemini-3.8-flash");
    expect(terminal(h)).toEqual([{ type: "done" }]);
  });

  test("thinking level: xhigh selects extra after the model; an unoffered level is a 400", async () => {
    const h = await run(script(), { parsed: parsed({ modelId: "gemini-4-argon" }, "xhigh") });
    expect(methods(h)).toEqual(["initialize", "session/new", "session/set_config_option", "session/set_config_option", "session/prompt"]);
    expect(h.sent[2]!.params.configId).toBe("model");
    expect(h.sent[3]!.params).toMatchObject({ configId: "thought_level", value: "extra" });
    const narrow = await run(script(undefined, { initial: [modelOption("gemini-3.8-flash", OFFERED), thoughtOption("low", ["low", "high"])] }), { parsed: parsed({}, "max") });
    expect(errorCode(narrow)).toBe("agy_acp_effort_not_offered");
    expect(methods(narrow)).not.toContain("session/prompt");
  });

  test("model proof: unknown current value and a missing selector fail closed before prompting", async () => {
    const unknown = await run(script(undefined, { initial: [modelOption("mystery", OFFERED)] }));
    expect(errorCode(unknown)).toBe("agy_acp_model_unproven");
    const none = await run(script(undefined, { initial: [thoughtOption("high")] }));
    expect(errorCode(none)).toBe("agy_acp_unsupported_selection");
    for (const h of [unknown, none]) expect(methods(h)).not.toContain("session/prompt");
  });

  test("a mid-turn switch to a different model, or a removed selector, cancels the turn", async () => {
    for (const replacement of [[modelOption("claude-opus-5-5", OFFERED)], [thoughtOption("high")]]) {
      const h = await run(script((frame, api) => {
        if (frame.method !== "session/prompt") return;
        api.notify({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "part" } });
        api.notify({ sessionUpdate: "config_option_update", configOptions: replacement });
        return true;
      }));
      expect(errorCode(h)).toBe("agy_acp_model_switched");
      expect(methods(h)).toContain("session/cancel");
    }
  });

  test("terminal table", async () => {
    const cases: Array<[string, Record<string, unknown>]> = [
      ["end_turn", { type: "done" }],
      ["max_tokens", { type: "done", stopReason: "max_tokens" }],
      ["refusal", { type: "incomplete", reason: "content_filter", retryable: false }],
      ["max_turn_requests", { type: "error", code: "agy_acp_turn_limit", status: 502 }],
      ["cancelled", { type: "error", code: "agy_acp_cancelled", status: 502 }],
      ["something_new", { type: "error", code: "agy_acp_protocol", status: 502 }],
    ];
    for (const [stopReason, expected] of cases) {
      const h = await run(script(undefined, { stopReason }));
      expect(terminal(h)).toHaveLength(1);
      expect(terminal(h)[0]).toMatchObject(expected);
    }
  });

  test("Authentication required at any phase is a 401 with the login hint", async () => {
    for (const method of ["initialize", "session/new", "session/set_config_option", "session/prompt"]) {
      const h = await run(script((frame, api) => {
        if (frame.method !== method) return;
        api.error(frame.id, -32000, `Authentication required ${SENTINEL}`);
        return true;
      }), { parsed: parsed({ modelId: "gemini-4-argon" }) });
      const error = terminal(h)[0] as { status: number; code: string; message: string };
      expect(error).toMatchObject({ status: 401, errorType: "authentication_error", code: "agy_login_required" });
      expect(error.message).toContain("agy acp --login");
      expect(error.message).not.toContain(SENTINEL);
    }
  });

  test("permission requests are refused with the exact cancelled outcome; other client requests are not executed", async () => {
    const h = await run(script((frame, api) => {
      if (frame.method !== "session/prompt") return;
      api.request(7, "session/request_permission", { sessionId: "s1", toolCall: { title: SENTINEL }, options: [{ optionId: "allow", kind: "allow_once", name: "Allow" }] });
      api.request("perm-2", "session/request_permission", { sessionId: "s1", options: [] });
      api.request(9, "fs/read_text_file", { path: "/etc/passwd" });
      api.reply(frame.id, { stopReason: "end_turn" });
      return true;
    }));
    const answers = h.sent.filter(f => f.method === undefined);
    expect(answers).toEqual([
      { jsonrpc: "2.0", id: 7, result: { outcome: { outcome: "cancelled" } } },
      { jsonrpc: "2.0", id: "perm-2", result: { outcome: { outcome: "cancelled" } } },
      { jsonrpc: "2.0", id: 9, error: { code: -32601, message: "Method not found" } },
    ]);
    expect(JSON.stringify(h.events)).not.toContain(SENTINEL);
  });

  test("child-authored text never reaches an error: stderr, error messages and early exit", async () => {
    const crashed = await run(script((frame, api) => {
      if (frame.method !== "session/prompt") return;
      api.stderr(`stack trace with ${SENTINEL}`);
      api.exit(3);
      return true;
    }));
    const error = terminal(crashed)[0] as { code: string; message: string };
    expect(error.code).toBe("agy_acp_protocol");
    expect(error.message).toContain("exit code 3");
    const failed = await run(script((frame, api) => {
      if (frame.method !== "session/prompt") return;
      api.error(frame.id, -32603, `internal: ${SENTINEL}`);
      return true;
    }));
    for (const h of [crashed, failed]) expect(JSON.stringify(h.events)).not.toContain(SENTINEL);
  });

  test("a caller abort during the prompt sends session/cancel and emits no terminal", async () => {
    const abort = new AbortController();
    const h = await run(script((frame, api) => {
      if (frame.method !== "session/prompt") return;
      api.notify({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "partial" } });
      queueMicrotask(() => abort.abort());
      return true;
    }), { abort });
    expect(methods(h)).toContain("session/cancel");
    expect(terminal(h)).toEqual([]);
  });
});

describe("agy acp use policy at runTurn", () => {
  test("disallowed turns are refused before any probe or spawn", async () => {
    const cases: Array<[Parameters<typeof run>[1], string]> = [
      [{ headers: new Headers({ "x-codex-parent-thread-id": "" }) }, "agy_acp_interactive_only"],
      [{ comboAttempt: true }, "agy_acp_interactive_only"],
      [{ internalDecisionCall: true }, "agy_acp_interactive_only"],
      [{ subagentFallback: true }, "agy_acp_interactive_only"],
      [{ agyAcpUnattendedHttpTurn: true }, "agy_acp_interactive_only"],
      [{ local: false }, "agy_acp_local_only"],
    ];
    for (const [opts, code] of cases) {
      const h = await run(script(), opts);
      expect(h.spawned).toBe(0);
      expect(h.probed).toBe(0);
      expect(terminal(h)).toEqual([expect.objectContaining({ type: "error", status: 403, errorType: "permission_error", code })]);
      expect((terminal(h)[0] as { message: string }).message).toContain("Gemini API key or Gemini Enterprise Agent Platform");
    }
  });

  test("a missing or old CLI fails closed with the install hint", async () => {
    const missing = await run(script(), { deps: { resolveBinary: () => undefined } });
    expect(terminal(missing)[0]).toMatchObject({ status: 503, code: "agy_acp_unavailable" });
    const old = await run(script(), { deps: { probeVersion: async () => ({ ok: false, reason: "too_old", version: "1.3.3" }) } });
    expect((terminal(old)[0] as { message: string }).message).toContain("found 1.3.3");
    expect(old.spawned).toBe(0);
  });
});

describe("host tools and multimodal replay", () => {
  const tool = { name: "read_fixture", description: "Read a test fixture", parameters: { type: "object", properties: {} } };
  function withTool(): OcxParsedRequest {
    const request = parsed();
    request.context.tools = [tool];
    return request;
  }
  const call = { toolCallId: "local-1", name: "mcp_opencodex_read_fixture", rawInput: { toolSummary: "Read fixture" } };

  test("enforces the host argument limits on both ACP call paths and cleans up the turn", async () => {
    let nested: unknown = null;
    for (let depth = 0; depth < 64; depth++) nested = [nested];
    const cases = [
      { rawInput: { items: nested } },
      { rawInput: { items: Array(10_000).fill(null) } },
      { args: { text: "x".repeat(TRANSLATOR_MAX_CALL_ARGUMENT_BYTES) } },
    ];
    for (const args of cases) {
      const result = await run(script((frame, api) => {
        if (frame.method !== "session/prompt") return;
        const toolCall = { toolCallId: call.toolCallId, name: call.name, ...args };
        if ("args" in args) api.request(101, "session/request_permission", { sessionId: "s1", toolCall });
        else api.notify({ sessionUpdate: "tool_call", ...toolCall });
        return true;
      }), { parsed: withTool(), deps: { createWorkspace: () => createTurnWorkspace(tmpdir() + "/test-home") } });
      expect(terminal(result)).toMatchObject([{ type: "error", code: "agy_acp_protocol" }]);
      expect(result.events.some(event => event.type === "tool_call_start")).toBe(false);
      expect(existsSync(result.cwd)).toBe(false);
    }
  });

  test("resumes the same session for a host tool result and the next user message", async () => {
    const request = Object.assign(withTool(), { _codexOwnThreadId: crypto.randomUUID(), _agyAcpPrincipalSeed: ownerSeed() });
    const image = (data: string) => ({ type: "image" as const, imageUrl: "data:image/png;base64," + data });
    request.context.messages = [{ role: "user", content: [image("AQ==")], timestamp: 0 }];
    const first = await run(script((frame, api) => {
      if (frame.method !== "session/prompt") return;
      api.request(101, "session/request_permission", { sessionId: "s1", toolCall: {
        ...call, rawInput: { ...call.rawInput, rows: [{ text: "café", ready: false }, null] },
      } });
      return true;
    }, { image: true }), { parsed: request, headers: newSessionHeaders(), deps: { createWorkspace: () => createTurnWorkspace(tmpdir() + "/test-home") } });
    expect(existsSync(first.cwd)).toBe(false);
    expect(first.sent.find(frame => frame.id === 101)?.result).toEqual({ outcome: { outcome: "cancelled" } });
    const start = first.events.find(event => event.type === "tool_call_start");
    expect(start?.name).toBe(tool.name);
    expect(start?.id).toMatch(/^call_[A-Za-z0-9]{32}$/);
    expect(first.events.find(event => event.type === "tool_call_delta")).toMatchObject({
      arguments: JSON.stringify({ rows: [{ text: "café", ready: false }, null] }),
    });
    expect(terminal(first)).toMatchObject([{ type: "done", stopReason: "tool_use" }]);

    request.context.messages = [
      ...request.context.messages,
      { role: "assistant", content: [{ type: "toolCall", name: tool.name, id: start!.id, arguments: {} }], timestamp: 0 },
      { role: "toolResult", toolName: tool.name, toolCallId: start!.id, content: [image("Ag==")], timestamp: 0, isError: false },
      { role: "user", content: "use the new result", timestamp: 1 },
    ];
    request.options.toolChoice = "none";
    const agent = script((frame, api, state) => {
      if (frame.method === "initialize") api.reply(frame.id, { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {} }, promptCapabilities: { image: true } } });
      else if (frame.method === "session/resume") {
        expect(frame.params.sessionId).toBe("s1");
        api.reply(frame.id, { configOptions: state.config });
      } else return;
      return true;
    });
    const tooLarge = {
      ...request, context: { ...request.context, messages: request.context.messages.map(m =>
        m.role === "toolResult" ? { ...m, content: "x".repeat(MAX_ACP_PROMPT_BYTES) } : m) },
    };
    const rejected = await run(agent, { parsed: tooLarge });
    expect(errorCode(rejected)).toBe("agy_acp_input_too_large");
    expect(methods(rejected)).toEqual(["initialize", "session/resume"]);
    const second = await run(agent, { parsed: request });
    expect(methods(second)).toContain("session/resume");
    expect(methods(second)).not.toContain("session/new");
    const blocks = second.sent.find(frame => frame.method === "session/prompt")!.params.prompt as Frame[];
    expect(blocks.filter(block => block.type === "image").map(block => block.data)).toEqual(["Ag=="]);
    expect(blocks.map(block => block.text ?? "").join("")).toMatch(/\[result id=local-1\][\s\S]*\[User\]\nuse the new result/);
    expect(terminal(second)).toMatchObject([{ type: "done" }]);
    request.context.messages.push(
      { role: "assistant", content: [{ type: "text", text: "hello" }], timestamp: 1 },
      { role: "user", content: "continue", timestamp: 2 },
    );
    const third = await run(agent, { parsed: request });
    expect(terminal(third)).toMatchObject([{ type: "done" }]);
    expect(methods(third)).toContain("session/resume");
    expect(methods(third)).not.toContain("session/new");
    expect(third.sent.find(frame => frame.method === "session/prompt")!.params.prompt.at(-1).text).toEndWith("[User]\ncontinue");
  });

  test("captures a permission request followed by its cancellation in one stdout read", async () => {
    const result = await run(script((frame, api) => {
      if (frame.method !== "session/prompt") return;
      api.batch([
        { jsonrpc: "2.0", id: 101, method: "session/request_permission", params: { sessionId: "s1", toolCall: call } },
        { jsonrpc: "2.0", id: frame.id, result: { stopReason: "cancelled" } },
      ]);
      return true;
    }), { parsed: withTool(), deps: { createWorkspace: () => createTurnWorkspace(tmpdir() + "/test-home") } });
    expect(terminal(result)).toMatchObject([{ type: "done", stopReason: "tool_use" }]);
    expect(result.events.filter(event => event.type === "tool_call_start")).toHaveLength(1);
    expect(result.sent.find(frame => frame.id === 101)?.result.outcome.outcome).toBe("cancelled");
  });

  test("latest user input retains its images intact or fails before sending", async () => {
    const request = parsed();
    const large = { type: "text" as const, text: "x".repeat(MAX_ACP_PROMPT_BYTES / 3) };
    const images = ["AQ==", "Ag=="].map(data => ({ type: "image" as const, imageUrl: "data:image/png;base64," + data }));
    request.context.messages = [{ role: "user", timestamp: 0, content: [large, ...images, large] }];
    const result = await run(script(undefined, { image: true }), { parsed: request });
    const blocks = result.sent.find(frame => frame.method === "session/prompt")!.params.prompt as Frame[];
    expect(blocks.filter(block => block.type === "image").map(block => block.data)).toEqual(["AQ==", "Ag=="]);
    expect(Buffer.byteLength(blocks.map(block => block.text ?? "").join(""))).toBeLessThanOrEqual(MAX_ACP_PROMPT_BYTES);
    const unsupported = await run(script(), { parsed: request });
    expect(errorCode(unsupported)).toBe("unsupported_input_modality");
    expect(methods(unsupported)).not.toContain("session/prompt");
  });

  test("fresh replay keeps the latest sentence inside the CLI generation-record prefix", async () => {
    const request = parsed();
    const lastSentence = "只回复最终核对词：蓝色云雀。";
    request.context.messages = [
      { role: "user", timestamp: 0, content: "history ".repeat(22_400) },
      { role: "assistant", timestamp: 1, content: [{ type: "toolCall", name: "read", id: "r", arguments: {} }] },
      { role: "toolResult", timestamp: 2, toolName: "read", toolCallId: "r", isError: false, content: "旧".repeat(6_200) },
      { role: "user", timestamp: 3, content: lastSentence },
    ];
    const text = acpPromptBlocks(request, true).map(b => b.type === "text" ? b.text : "").join("");
    // Independent observed limits, not derived from the constant under test. Include CLI wrapper bytes.
    const recorded = Buffer.from("w".repeat(418) + text).subarray(0, 191_998);
    expect(recorded.includes(Buffer.from(lastSentence))).toBe(true);
    expect(text).toEndWith(lastSentence);
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(180_000);
    expect(text).toContain("[History shortened:");
  });

  test("UTF-8 replay drops old history before touching the current instruction", async () => {
    const current = "中🙂".repeat(13_000) + "MIDDLE INSTRUCTION" + "界".repeat(27_000);
    const request = parsed();
    request.context.messages = [{ role: "user", content: "old".repeat(15_000), timestamp: 0 },
      { role: "assistant", content: [{ type: "text", text: "old proposal" }], timestamp: 1 },
      { role: "user", content: current, timestamp: 2 }];
    const text = (acpPromptBlocks(request, true)[0] as { text: string }).text;
    expect(text).toContain("1 message blocks omitted");
    expect(text).toEndWith(current);
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(MAX_ACP_PROMPT_BYTES);
    request.context.messages = [{ role: "user", content: current + "🙂".repeat(4000), timestamp: 3 }];
    const rejected = await run(script(), { parsed: request });
    expect(errorCode(rejected)).toBe("agy_acp_input_too_large");
    expect(methods(rejected)).not.toContain("session/prompt");
  });

  test.each([false, true])("parsed reasoning and multiple current inputs resume only an unchanged answer (edited: %s)", async edited => {
    const owner = { _codexOwnThreadId: crypto.randomUUID(), _agyAcpPrincipalSeed: ownerSeed() };
    const model = "gemini-3.8-flash";
    const input = [{ role: "user", content: "first" }];
    const agent = script((frame, api, state) => {
      if (frame.method === "initialize") api.reply(frame.id, { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {} } } });
      else if (frame.method === "session/resume") api.reply(frame.id, { configOptions: state.config });
      else return;
      return true;
    });
    expect(terminal(await run(agent, { parsed: Object.assign(parseRequest({ model, input }), owner), headers: newSessionHeaders() }))).toMatchObject([{ type: "done" }]);
    const next = Object.assign(parseRequest({ model, input: [...input,
      { type: "reasoning", summary: [{ type: "summary_text", text: "thinking" }] },
      { role: "assistant", content: [{ type: "output_text", text: edited ? "edited" : "hello" }] },
      { role: "user", content: "limit the scope" }, { role: "user", content: "continue" }] }), owner);
    const result = await run(agent, { parsed: next });
    if (edited) expect(errorCode(result)).toBe("agy_acp_session_conflict");
    else expect(terminal(result)).toMatchObject([{ type: "done" }]);
    expect(methods(result)).not.toContain("session/new");
    expect(methods(result).includes("session/resume")).toBe(!edited);
    if (!edited) expect(result.sent.find(f => f.method === "session/prompt")!.params.prompt).toEqual([
      { type: "text", text: expect.stringContaining("No client tools are available for this turn.") },
      { type: "text", text: "[User]\nlimit the scope\n\n[User]\ncontinue" },
    ]);
  });

  test("cannot omit a sibling instruction from a multi-message user turn", async () => {
    const req = parsed();
    req.context.messages = [{ role: "user", timestamp: 1, content: "a".repeat(MAX_ACP_PROMPT_BYTES - 30) },
      { role: "user", timestamp: 2, content: "second instruction" }];
    expect(() => acpPromptBlocks(req, true, undefined, true)).toThrow(AcpPromptTooLarge);
  });

  test.each([0, 4])("images in omitted history do not consume outgoing image budgets (+%d bytes)", async extra => {
    const req = parsed();
    const image = { type: "image" as const, imageUrl: "data:image/png;base64," + "A".repeat(4 * 1024 * 1024) };
    req.context.messages = [{ role: "user", timestamp: 1, content: [{ ...image, imageUrl: image.imageUrl + "A".repeat(extra) },
      { type: "text", text: "x".repeat(MAX_ACP_PROMPT_BYTES) }] },
      { role: "assistant", timestamp: 2, content: [{ type: "text", text: "OK" }] }, { role: "user", timestamp: 3, content: [image] }];
    expect(acpPromptBlocks(req, true).filter((b: Frame) => b.type === "image")).toHaveLength(1);
  });

  test.each(["continue", "fork", "other owner", "no owner", "expired upstream", "missing config", "config notification", "auth error"])("native resume: %s", async mode => {
    const opts = parsed({ _codexOwnThreadId: crypto.randomUUID(), _agyAcpPrincipalSeed: ownerSeed() });
    const agent = script((frame, api, state) => {
      if (frame.method === "initialize") {
        api.reply(frame.id, { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {} } } });
      } else if (frame.method === "session/resume") {
        expect(frame.params.sessionId).toBe("s1");
        if (mode === "expired upstream") api.error(frame.id, -32602, "gone");
        else if (mode === "auth error") api.error(frame.id, -32000, "auth");
        else if (mode === "config notification") {
          api.notify({ sessionUpdate: "config_option_update", configOptions: state.config });
          api.reply(frame.id, {});
        } else api.reply(frame.id, mode === "missing config" ? {} : { configOptions: state.config });
      } else return;
      return true;
    });
    expect(terminal(await run(agent, { parsed: opts, headers: newSessionHeaders() }))).toMatchObject([{ type: "done" }]);
    opts.context.messages.push({ role: "assistant", content: [{ type: "text", text: mode === "fork" ? "different" : "hello" }], timestamp: 1 },
      { role: "user", content: "next", timestamp: 2 });
    if (mode === "other owner") opts._agyAcpPrincipalSeed = ownerSeed("b");
    if (mode === "no owner") opts._agyAcpPrincipalSeed = undefined;
    const second = await run(agent, { parsed: opts });
    const prompts = second.sent.filter(f => f.method === "session/prompt");
    if (mode === "auth error") {
      expect(errorCode(second)).toBe("agy_login_required"); expect(prompts).toHaveLength(0); return;
    }
    expect(methods(second)).not.toContain("session/new");
    expect(methods(second).includes("session/resume")).toBe(!["fork", "other owner", "no owner"].includes(mode));
    if (["continue", "config notification"].includes(mode)) {
      expect(terminal(second)).toMatchObject([{ type: "done" }]);
      expect(prompts).toHaveLength(1);
      expect(prompts[0]!.params.prompt.at(-1)?.text).toContain("[User]\nnext");
      expect(prompts[0]!.params.prompt.at(-1)?.text).not.toContain("hi there");
      const repeat = await run(agent, { parsed: opts });
      expect(methods(repeat)).toEqual([]);
    } else {
      expect(prompts).toHaveLength(0);
      expect(errorCode(second)).toBe(mode === "no owner" ? "agy_acp_session_identity_required"
        : ["expired upstream", "missing config"].includes(mode) ? "agy_acp_session_resume_failed"
          : mode === "other owner" ? "agy_acp_session_unbound" : "agy_acp_session_conflict");
    }
  });

  test.each(["loaded", "wrong ID", "missing ID", "load ambiguous", "load auth", "wrong missing ID", "no admission", "rebuilt", "projected current image", "denied native read", "denied read then cancelled", "denied required read", "denied with required todo", "rejected candidate before send", "uncertain creation", "interrupted archive", "uncertain new prompt", "cancelled without denial"])("bound automatic recovery: %s", async mode => {
    const request = parsed({ _codexOwnThreadId: crypto.randomUUID() });
    const requireTool = mode === "denied required read" || mode === "denied with required todo";
    const deniedRead = mode === "denied native read" || mode === "denied read then cancelled" || requireTool;
    request.context.messages[0]!.content = "archive start " + "x".repeat(150_000) + " archive end";
    const agentCapabilities = { loadSession: true, sessionCapabilities: { resume: {} } };
    const first = await run(script((frame, api) => {
      if (frame.method !== "initialize") return;
      api.reply(frame.id, { protocolVersion: 1, agentCapabilities });
      return true;
    }), { parsed: request, headers: newSessionHeaders() });
    expect(terminal(first)).toMatchObject([{ type: "done" }]);
    request.context.messages.push({ role: "assistant", content: [{ type: "text", text: "hello" }], timestamp: 1 },
      { role: "user", content: mode === "projected current image"
        ? [{ type: "text", text: "current question" }, { type: "image", imageUrl: "data:image/png;base64,AQ==" }]
        : "current question", timestamp: 2 });
    let chunks = 0;
    let newSessions = 0;
    const agent = script((frame, api, state) => {
      if (frame.method === "initialize") api.reply(frame.id, { protocolVersion: 1, agentCapabilities });
      else if (frame.method === "session/resume") {
        if (frame.params.sessionId === "replacement") api.reply(frame.id, { sessionId: "replacement", configOptions: state.config });
        else api.error(frame.id, -32603, "Failed to read session s1; retry, or load it with session/load");
      } else if (frame.method === "session/load") {
        expect(frame.params.sessionId).toBe("s1");
        if (["loaded", "wrong ID", "missing ID"].includes(mode)) {
          api.notify({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "restored history must not stream" } });
          api.reply(frame.id, { sessionId: mode === "loaded" ? "s1" : mode === "wrong ID" ? "other" : undefined, configOptions: state.config });
        } else if (mode === "load ambiguous") api.error(frame.id, -32603, "storage temporarily unavailable");
        else if (mode === "load auth") api.error(frame.id, -32000, "auth");
        else api.error(frame.id, -32002, mode === "wrong missing ID" ? "Session not found: other" : "Session not found: s1");
      } else if (frame.method === "session/new") {
        if (mode === "uncertain creation") { api.exit(1); return true; }
        const configOptions = mode === "rejected candidate before send" && ++newSessions === 1
          ? [modelOption("gemini-4-argon", ["gemini-4-argon"])] : state.config;
        api.reply(frame.id, { sessionId: "replacement", configOptions });
      } else if (frame.method === "session/prompt") {
        if (frame.params.sessionId !== "replacement") return;
        const archive = frame.params.prompt[0].text.startsWith("OpenCodex is transferring archived conversation data");
        if (archive) {
          if (mode === "interrupted archive") { api.exit(1); return true; }
          api.notify({ sessionUpdate: "usage_update", used: ++chunks * 35_000, size: 1_048_576 }, "replacement");
        } else if (mode === "uncertain new prompt") { api.exit(1); return true; }
        if (!archive && (deniedRead || mode === "cancelled without denial") && frame.params.prompt.at(-1).text.includes("current question")) {
          if (deniedRead) api.request(701, "session/request_permission", { sessionId: "replacement", toolCall: {
            toolCallId: "native-read", name: "read_file", status: "pending", rawInput: { path: "/test/SKILL.md" },
          } });
          api.reply(frame.id, { stopReason: mode.includes("cancelled") ? "cancelled" : "end_turn",
            usage: { inputTokens: 700, outputTokens: 70, thoughtTokens: 20 } });
          return true;
        }
        api.notify({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: archive ? "OCX_HISTORY_RECEIVED" : "replacement answer" } }, "replacement");
        api.reply(frame.id, { stopReason: "end_turn", usage: archive
          ? { inputTokens: 1000, outputTokens: 25, cachedReadTokens: 300, cachedWriteTokens: 17, thoughtTokens: 2 }
          : { inputTokens: 700, outputTokens: 70, cachedReadTokens: 200, cachedWriteTokens: 5, thoughtTokens: 20 } });
      } else return;
      return true;
    });
    const funded: number[] = [];
    const sends: number[] = [];
    if (deniedRead) request.context.tools = [{ ...tool, name: mode === "denied with required todo" ? "todo" : "read" }];
    if (requireTool) request.options.toolChoice = "required";
    const opts = { parsed: request, admitHistory: mode !== "no admission",
      ...(deniedRead ? { deps: { createWorkspace: () => createTurnWorkspace(tmpdir() + "/test-home") } } : {}),
      describeAgyPromptImages: mode !== "projected current image" ? undefined : async (prompt: OcxParsedRequest) => {
        expect(prompt.context.messages).toEqual(request.context.messages.slice(-1));
        return { ...prompt, context: { ...prompt.context, messages: [{ role: "user" as const, timestamp: 2,
          content: "current question\nfixture image description" }] } };
      } };
    const result = await run(agent, { ...opts, sendAccounting: {
      fundAgyHistoryImport: n => funded.push(n), onPhysicalSend: ({ ordinal }) => sends.push(ordinal),
    } });
    const prompts = result.sent.filter(f => f.method === "session/prompt");
    const prefix = ["initialize", "session/resume", "session/load"];
    if (mode === "loaded") {
      expect(methods(result)).toEqual([...prefix, "session/prompt"]);
      expect(prompts[0]!.params.sessionId).toBe("s1");
      expect(prompts[0]!.params.prompt.at(-1)?.text).toContain("current question");
      expect(prompts[0]!.params.prompt.at(-1)?.text).not.toContain("archive start");
      expect(JSON.stringify(result.events)).not.toContain("restored history must not stream");
      expect(sends).toEqual([1]);
      expect(funded).toEqual([]);
      expect(terminal(result)).toMatchObject([{ type: "done" }]);
    } else if (mode === "rejected candidate before send" || mode === "uncertain creation") {
      expect(methods(result)).toEqual([...prefix, "session/new"]);
      expect(sends).toEqual([]);
      expect(errorCode(result)).toBe(mode === "uncertain creation" ? "agy_acp_protocol" : "agy_acp_model_not_offered");
      const retry = await run(agent, opts);
      if (mode === "uncertain creation") {
        expect(errorCode(retry)).toBe("agy_acp_session_conflict");
        expect(methods(retry)).toEqual(prefix);
      } else {
        expect(terminal(retry)).toMatchObject([{ type: "done" }]);
        expect(methods(retry)).toEqual([...prefix, "session/new", ...Array(3).fill("session/prompt")]);
      }
    } else if (mode === "rebuilt" || mode === "projected current image" || deniedRead || mode === "interrupted archive" || mode === "uncertain new prompt" || mode === "cancelled without denial") {
      const promptCount = mode === "interrupted archive" ? 1 : 3;
      expect(methods(result)).toEqual([...prefix, "session/new", ...Array(promptCount).fill("session/prompt")]);
      expect(funded).toEqual([3]);
      expect(sends).toEqual([1, 2, 3].slice(0, promptCount));
      expect(prompts[0]!.params.prompt[0].text).toContain("archive start");
      expect(JSON.stringify(result.events)).not.toContain("OCX_HISTORY_RECEIVED");
      if (mode === "rebuilt" || mode === "projected current image" || deniedRead) {
        expect(prompts[1]!.params.prompt[0].text).toContain("archive end");
        const visiblePrompt = "[System]\nbe brief\n\n[User]\ncurrent question"
          + (mode === "projected current image" ? "\nfixture image description" : "");
        if (deniedRead) {
          expect(prompts[2]!.params.prompt.at(-1)?.text).toBe(visiblePrompt);
          expect(terminal(result)).toMatchObject([{ type: "error", code: "agy_acp_native_read_denied", retryable: false,
            usage: { inputTokens: 3334, outputTokens: 120, reasoningOutputTokens: 24 } }]);
        } else {
          expect(prompts[2]!.params.prompt).toEqual([
            { type: "text", text: expect.stringContaining("No client tools are available for this turn.") },
            { type: "text", text: visiblePrompt },
          ]);
          expect(terminal(result)).toMatchObject([{ type: "done", usage: { inputTokens: 3539, outputTokens: 120,
            cachedInputTokens: 800, cacheReadInputTokens: 800, cacheCreationInputTokens: 39, reasoningOutputTokens: 24 } }]);
          request.context.messages.push({ role: "assistant", content: [{ type: "text", text: "replacement answer" }], timestamp: 3 });
        }
        request.context.messages.push({ role: "user", content: "next after recovery", timestamp: 4 });
        if (requireTool) request.options.toolChoice = "auto";
        const next = await run(agent, opts); // New adapter and SQLite connection.
        expect(methods(next)).toEqual(["initialize", "session/resume", "session/prompt"]);
        expect(next.sent[1]!.params.sessionId).toBe("replacement");
        expect(next.sent[2]!.params.prompt.at(-1)?.text).toContain("next after recovery");
        expect(next.sent[2]!.params.prompt.at(-1)?.text).not.toContain("archive");
        expect(terminal(next)).toMatchObject([{ type: "done" }]);
      } else {
        expect(errorCode(result)).toBe(mode === "interrupted archive" ? "agy_acp_history_import_failed"
          : mode === "cancelled without denial" ? "agy_acp_cancelled" : "agy_acp_protocol");
        const retry = await run(agent, opts);
        expect(errorCode(retry)).toBe("agy_acp_session_conflict");
        expect(methods(retry)).toEqual([]);
      }
    } else {
      expect(methods(result)).toEqual(prefix);
      expect(sends).toEqual([]);
      expect(funded).toEqual([]);
      expect(errorCode(result)).toBe(mode === "load auth" ? "agy_login_required" : "agy_acp_session_resume_failed");
    }
  });

  test("a captured tool turn retains live usage without a final prompt reply", async () => {
    const result = await run(script((frame, api) => {
      if (frame.method !== "session/prompt") return;
      api.notify({ sessionUpdate: "usage_update", used: 1000, usage: { inputTokens: 90, outputTokens: 10, cachedReadTokens: 40 } });
      api.notify({ sessionUpdate: "tool_call", ...call });
      return true;
    }), { parsed: withTool(), deps: { createWorkspace: () => createTurnWorkspace(tmpdir() + "/test-home") } });
    expect(terminal(result)).toMatchObject([{ type: "done", stopReason: "tool_use", usage: {
      inputTokens: 130, outputTokens: 10, cachedInputTokens: 40, contextTotalTokens: 1000,
    } }]);
  });

  test("does not infer creation from a one-message request", async () => {
    const request = parsed({ _codexOwnThreadId: crypto.randomUUID(), _agyAcpPrincipalSeed: ownerSeed() });
    const result = await run(script(), { parsed: request });
    expect(errorCode(result)).toBe("agy_acp_session_unbound");
    expect(methods(result)).toEqual([]);
  });

  test("recovers a dead preparation lease without discarding the session or recovering a sent prompt", async () => {
    const child = Bun.spawn([process.execPath, "-e", "process.exit(0)"], { stdout: "ignore", stderr: "ignore" });
    await child.exited;
    const abandoned = `${child.pid}:${crypto.randomUUID()}`;
    const live = newSessionLease();
    sessionHome ??= mkdtempSync(join(tmpdir(), "ocx-agy-test-sessions-"));
    const store = openAgySessionStore(sessionHome);
    try {
      for (const [key, lease] of [["abandoned", abandoned], ["live", live], ["sent", abandoned]] as const) {
        expect(store.reserveCreation(key, "scope", lease)).toBe(true);
        expect(store.bind(key, lease, `${key}-native-id`)).toBe(true);
      }
      expect(store.beginPrompt("sent", abandoned)).toBe(true);
    } finally { store.close(); }
    const reopened = openAgySessionStore(sessionHome);
    try {
      expect(reopened.get("abandoned")).toMatchObject({ id: "abandoned-native-id", phase: "ready" });
      expect(reopened.get("live")).toMatchObject({ id: "live-native-id", phase: "preparing" });
      expect(reopened.get("sent")).toMatchObject({ id: "sent-native-id", phase: "sending" });
    } finally { reopened.close(); }
  });

  test("an acknowledged refusal permits a different question on the same session", async () => {
    const request = parsed({ _codexOwnThreadId: crypto.randomUUID(), _agyAcpPrincipalSeed: ownerSeed() });
    const first = await run(script(undefined, { stopReason: "refusal" }), { parsed: request, headers: newSessionHeaders() });
    expect(terminal(first)).toEqual([expect.objectContaining({ type: "incomplete", reason: "content_filter", retryable: false })]);
    request.context.messages.push({ role: "user", content: "another question", timestamp: 1 });
    const next = await run(script((frame, api, state) => {
      if (frame.method === "initialize") api.reply(frame.id, { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {} } } });
      else if (frame.method === "session/resume") {
        expect(frame.params.sessionId).toBe("s1");
        api.reply(frame.id, { configOptions: state.config });
      } else return;
      return true;
    }), { parsed: request });
    expect(methods(next)).toEqual(["initialize", "session/resume", "session/prompt"]);
    expect(next.sent.at(-1)!.params.prompt.at(-1)?.text).toContain("another question");
    expect(next.sent.at(-1)!.params.prompt.at(-1)?.text).not.toContain("hi there");
    expect(terminal(next)).toMatchObject([{ type: "done" }]);
  });

  test("retains the ID when setup fails before the first prompt", async () => {
    const parsedRequest = parsed({ _codexOwnThreadId: crypto.randomUUID(), _agyAcpPrincipalSeed: ownerSeed() });
    const broken = await run(script((frame, api) => {
      if (frame.method !== "session/new") return;
      api.reply(frame.id, { sessionId: "saved-id" });
      return true;
    }), { parsed: parsedRequest, headers: newSessionHeaders() });
    expect(errorCode(broken)).toBe("agy_acp_unsupported_selection");
    expect(methods(broken)).not.toContain("session/prompt");
    const retried = await run(script((frame, api, state) => {
      if (frame.method === "initialize") api.reply(frame.id, { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {} } } });
      else if (frame.method === "session/resume") {
        expect(frame.params.sessionId).toBe("saved-id");
        api.reply(frame.id, { configOptions: state.config });
      } else if (frame.method === "session/prompt") {
        expect(frame.params.sessionId).toBe("saved-id");
        api.reply(frame.id, { stopReason: "end_turn" });
      } else return;
      return true;
    }), { parsed: parsedRequest });
    expect(terminal(retried)).toMatchObject([{ type: "done" }]);
    expect(methods(retried)).toEqual(["initialize", "session/resume", "session/prompt"]);
  });

  test("does not repeat an unacknowledged creation or reset an interrupted session", async () => {
    const interrupted = parsed({ _codexOwnThreadId: crypto.randomUUID(), _agyAcpPrincipalSeed: ownerSeed() });
    const unacknowledged = await run(script((frame, api) => {
      if (frame.method !== "session/new") return;
      api.exit(1);
      return true;
    }), { parsed: interrupted, headers: newSessionHeaders() });
    expect(methods(unacknowledged)).toContain("session/new");
    const duplicate = await run(script(), { parsed: interrupted });
    expect(errorCode(duplicate)).toBe("agy_acp_session_conflict");
    expect(methods(duplicate)).toEqual([]);

    const next = { ...interrupted, _codexOwnThreadId: crypto.randomUUID() };
    const abort = new AbortController();
    await run(script(frame => {
      if (frame.method !== "session/prompt") return;
      abort.abort();
      return true;
    }), { parsed: next, abort, headers: newSessionHeaders() });
    const attempt = await run(script(), { parsed: next, headers: new Headers({ "x-opencodex-agy-new-session": "true" }) });
    expect(errorCode(attempt)).toBe("agy_acp_session_conflict");
    expect(methods(attempt)).toEqual([]);
  });

  test("a session can request only the exact tool names advertised for this turn", async () => {
    const result = await run(script((frame, api) => {
      if (frame.method !== "session/prompt") return;
      api.request(201, "session/request_permission", { sessionId: "s1", toolCall: { ...call, name: "shell" } });
      api.request(202, "session/request_permission", { sessionId: "another-session", toolCall: call });
      api.notify({ sessionUpdate: "tool_call", ...call, status: "failed" });
      api.notify({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } });
      api.reply(frame.id, { stopReason: "end_turn" });
      return true;
    }), { parsed: withTool(), deps: { createWorkspace: () => createTurnWorkspace(tmpdir() + "/test-home") } });
    for (const id of [201, 202]) {
      expect(result.sent.find(frame => frame.id === id)?.result.outcome.outcome).toBe("cancelled");
    }
    expect(result.events.some(event => event.type === "tool_call_start")).toBe(false);
    expect(terminal(result)).toMatchObject([{ type: "done" }]);
  });

  test("discards a captured call when the model changes in the same stdout batch", async () => {
    const result = await run(script((frame, api) => {
      if (frame.method !== "session/prompt") return;
      api.request(201, "session/request_permission", { sessionId: "s1", toolCall: { ...call, name: "shell" } });
      api.notify({ sessionUpdate: "tool_call", ...call });
      api.notify({ sessionUpdate: "config_option_update", configOptions: [modelOption("claude-opus-5-5", OFFERED)] });
      return true;
    }), { parsed: withTool(), deps: { createWorkspace: () => createTurnWorkspace(tmpdir() + "/test-home") } });
    expect(errorCode(result)).toBe("agy_acp_model_switched");
    expect(result.events.some(event => event.type === "tool_call_start")).toBe(false);
  });

  test("large tool results preserve inline images, UTF-8 text and exit status in order", async () => {
    const req = parsed();
    const text = { type: "text" as const, text: "🙂中".repeat(32_000) };
    const image = (data: string) => ({ type: "image" as const, imageUrl: "data:image/png;base64," + data });
    req.context.messages.push({ role: "assistant", timestamp: 1, content: [{ type: "toolCall", id: "r", name: "render", arguments: {} }] },
      { role: "toolResult", toolCallId: "r", toolName: "render", isError: false, timestamp: 2,
        content: [image("AQ=="), text, image("Ag=="), text, image("Aw=="), { type: "text", text: "exit 0" }] });
    const blocks = acpPromptBlocks(req, true) as Frame[];
    expect(blocks.filter(b => b.type === "image").map(b => b.data)).toEqual(["AQ==", "Ag==", "Aw=="]);
    const sent = blocks.map(b => b.text ?? "").join("");
    expect(sent).toContain("tool output omitted"); expect(sent).toContain("exit 0"); expect(sent).not.toContain("\uFFFD");
    expect(Buffer.byteLength(sent)).toBeLessThanOrEqual(MAX_ACP_PROMPT_BYTES);
  });

  test("large tool output retains the scope, confirmation, call identity and final result", async () => {
    const request = parsed();
    request.context.messages = [
      { role: "user", content: "Fix delta.", timestamp: 0 },
      { role: "assistant", content: [{ type: "text", text: "I will edit and test." }], timestamp: 0 },
      { role: "user", content: "Go ahead.", timestamp: 0 },
      { role: "assistant", content: [{ type: "toolCall", name: "test_delta", id: "result-1", arguments: {} }], timestamp: 0 },
      { role: "toolResult", toolName: "test_delta", toolCallId: "result-1", isError: false, timestamp: 0,
        content: "start of output\n" + "a".repeat(MAX_ACP_PROMPT_BYTES * 2) + "\n3 tests passed" },
    ];
    const text = (acpPromptBlocks(request, true)[0] as { text: string }).text;
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(MAX_ACP_PROMPT_BYTES);
    const markers = ["Fix delta.", "I will edit and test.", "Go ahead.", "[call test_delta id=result-1]", "[result id=result-1]", "3 tests passed"];
    let end = 0;
    for (const marker of markers) {
      const index = text.indexOf(marker, end);
      expect(index).toBeGreaterThanOrEqual(end);
      end = index + marker.length;
    }
  });

  test("drops a pending tool call when the same stdout batch reports it failed or non-permission cancelled", async () => {
    for (const status of ["failed", "cancelled"] as const) {
      const result = await run(script((frame, api) => {
        if (frame.method !== "session/prompt") return;
        api.batch([
          { jsonrpc: "2.0", method: "session/update", params: { sessionId: "s1", update: { sessionUpdate: "tool_call", ...call } } },
          // ACP tool_call_update frequently carries only toolCallId + status.
          { jsonrpc: "2.0", method: "session/update", params: { sessionId: "s1", update: { sessionUpdate: "tool_call_update", toolCallId: call.toolCallId, status } } },
          { jsonrpc: "2.0", id: frame.id, result: { stopReason: "end_turn" } },
        ]);
        return true;
      }), { parsed: withTool(), deps: { createWorkspace: () => createTurnWorkspace(tmpdir() + "/test-home") } });
      expect(result.events.some(event => event.type === "tool_call_start")).toBe(false);
      expect(terminal(result)).toMatchObject([{ type: "done" }]);
    }
  });

  test("drops a permission-captured call on same-batch failure, but preserves it on adapter-triggered cancellation", async () => {
    const failed = await run(script((frame, api) => {
      if (frame.method !== "session/prompt") return;
      api.batch([
        { jsonrpc: "2.0", id: 101, method: "session/request_permission", params: { sessionId: "s1", toolCall: call } },
        { jsonrpc: "2.0", method: "session/update", params: { sessionId: "s1", update: { sessionUpdate: "tool_call_update", toolCallId: call.toolCallId, status: "failed" } } },
        { jsonrpc: "2.0", id: frame.id, result: { stopReason: "cancelled" } },
      ]);
      return true;
    }), { parsed: withTool(), deps: { createWorkspace: () => createTurnWorkspace(tmpdir() + "/test-home") } });
    expect(failed.events.some(event => event.type === "tool_call_start")).toBe(false);
    expect(errorCode(failed)).toBe("agy_acp_cancelled");

    const cancelledAfterPermission = await run(script((frame, api) => {
      if (frame.method !== "session/prompt") return;
      api.batch([
        { jsonrpc: "2.0", id: 102, method: "session/request_permission", params: { sessionId: "s1", toolCall: call } },
        { jsonrpc: "2.0", method: "session/update", params: { sessionId: "s1", update: { sessionUpdate: "tool_call_update", toolCallId: call.toolCallId, status: "cancelled" } } },
        { jsonrpc: "2.0", id: frame.id, result: { stopReason: "cancelled" } },
      ]);
      return true;
    }), { parsed: withTool(), deps: { createWorkspace: () => createTurnWorkspace(tmpdir() + "/test-home") } });
    expect(cancelledAfterPermission.events.filter(event => event.type === "tool_call_start")).toHaveLength(1);
    expect(terminal(cancelledAfterPermission)).toMatchObject([{ type: "done", stopReason: "tool_use" }]);
  });

  test("bounds per-image and aggregate encoded image bytes before sending session/prompt", async () => {
    const oversizedSingle = parsed();
    oversizedSingle.context.messages = [{
      role: "user",
      timestamp: 0,
      content: [{ type: "image", imageUrl: "data:image/png;base64," + "A".repeat(MAX_ACP_IMAGE_ENCODED_BYTES + 4) }],
    }];
    const singleResult = await run(script(undefined, { image: true }), { parsed: oversizedSingle });
    expect(errorCode(singleResult)).toBe("unsupported_input_modality");
    expect(methods(singleResult)).not.toContain("session/prompt");

    const halfOverAggregate = Math.floor(MAX_ACP_TOTAL_IMAGE_ENCODED_BYTES / 2) + 4;
    expect(halfOverAggregate).toBeLessThanOrEqual(MAX_ACP_IMAGE_ENCODED_BYTES);
    const oversizedTotal = parsed();
    oversizedTotal.context.messages = [{
      role: "user",
      timestamp: 0,
      content: [
        { type: "image", imageUrl: "data:image/png;base64," + "A".repeat(halfOverAggregate) },
        { type: "image", imageUrl: "data:image/png;base64," + "B".repeat(halfOverAggregate) },
      ],
    }];
    const totalResult = await run(script(undefined, { image: true }), { parsed: oversizedTotal });
    expect(errorCode(totalResult)).toBe("unsupported_input_modality");
    expect(methods(totalResult)).not.toContain("session/prompt");

    for (const badUrl of [
      "data:image/png;base64," + "\\".repeat(128),
      `data:image/${"a".repeat(100)};base64,AQ==`,
    ]) {
      const invalid = parsed();
      invalid.context.messages = [{ role: "user", timestamp: 0, content: [{ type: "image", imageUrl: badUrl }] }];
      const res = await run(script(undefined, { image: true }), { parsed: invalid });
      expect(errorCode(res)).toBe("unsupported_input_modality");
      expect(methods(res)).not.toContain("session/prompt");
    }
  });

  test("ignores a new tool call after a deferred prompt reply when the first pending call fails in the same batch", async () => {
    const secondCall = { ...call, toolCallId: "local-2" };
    const result = await run(script((frame, api) => {
      if (frame.method !== "session/prompt") return;
      api.batch([
        { jsonrpc: "2.0", method: "session/update", params: { sessionId: "s1", update: { sessionUpdate: "tool_call", ...call } } },
        { jsonrpc: "2.0", id: frame.id, result: { stopReason: "end_turn" } },
        { jsonrpc: "2.0", method: "session/update", params: { sessionId: "s1", update: { sessionUpdate: "tool_call_update", toolCallId: call.toolCallId, status: "failed" } } },
        { jsonrpc: "2.0", method: "session/update", params: { sessionId: "s1", update: { sessionUpdate: "tool_call", ...secondCall } } },
      ]);
      return true;
    }), { parsed: withTool(), deps: { createWorkspace: () => createTurnWorkspace(tmpdir() + "/test-home") } });
    expect(result.events.some(event => event.type === "tool_call_start")).toBe(false);
    expect(terminal(result)).toMatchObject([{ type: "done" }]);
  });
});

describe.skipIf(process.platform === "win32")("manually selected agy accounts", () => {
  test("add, select and reset keep each CLI-owned login separate", async () => {
    const { mkdirSync } = await import("node:fs");
    const { addProfile } = await import("../../src/cli/account-agy");
    const { agyCatalogSelection, profileNames, removeProfile, selectedLaunch, selectProfile } = await import("../../src/adapters/agy-acp/profiles");
    const root = mkdtempSync(join(tmpdir(), "ocx-agy-account-test-"));
    const config = join(root, "config");
    const profiles = join(root, "profiles");
    const signIn = (dir: string) => {
      const data = join(dir, "antigravity-cli");
      mkdirSync(data, { mode: 0o700 });
      writeFileSync(join(data, "antigravity-oauth-token"), "fixture", { mode: 0o600 });
    };
    try {
      expect(selectedLaunch("1.5.3", config, profiles).args).toEqual([]);
      addProfile(profiles, "work", signIn);
      addProfile(profiles, "personal", signIn);
      expect(() => addProfile(profiles, "work", signIn)).toThrow();
      expect(() => addProfile(profiles, "../escape", signIn)).toThrow();
      expect(() => addProfile(profiles, "pending", () => {})).toThrow();
      expect(profileNames(profiles)).toEqual(["personal", "work"]);
      for (const name of ["work", "personal", "work"]) {
        selectProfile(name, config, profiles);
        const launch = selectedLaunch("1.5.18", config, profiles);
        expect(launch.args).toContain(join(profiles, name));
        expect(launch.env).toMatchObject({ GEMINI_HOME: join(profiles, name), AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "true" });
      }
      const previousCatalog = agyCatalogSelection(config, profiles)?.authority;
      expect(previousCatalog).toBeDefined();
      removeProfile("work", config, profiles);
      addProfile(profiles, "work", signIn);
      selectProfile("work", config, profiles);
      expect(agyCatalogSelection(config, profiles)?.authority).not.toBe(previousCatalog);
      expect(() => selectProfile("missing", config, profiles)).toThrow();
      expect(() => selectedLaunch("1.5.3", config, profiles)).toThrow();
      renameSync(join(profiles, "work"), join(profiles, ".away"));
      expect(() => selectedLaunch("1.5.18", config, profiles)).toThrow();
      selectProfile("default", config, profiles);
      expect(selectedLaunch("1.5.3", config, profiles)).toEqual({ args: [], env: {} });
    } finally {
      await removeTreeWithRetry(root);
    }
  });
});
