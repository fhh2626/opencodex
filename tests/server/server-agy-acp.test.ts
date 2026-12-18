/**
 * Antigravity ACP provider through the real server (plan 080): a loopback interactive turn reaches the
 * CLI and streams its answer; a subagent turn is refused by the pipeline preflight before any spawn.
 * The CLI is a fake (tests/fixtures/agy-acp/fake-agy.ts); no real agy runs.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { saveConfig } from "../../src/config";
import { startServer } from "../../src/server";
import type { OcxConfig } from "../../src/types";
import { readUsageEntries } from "../../src/usage/log";
import { resetVisionDescriptionCache } from "../../src/vision";
import { installIsolatedCodexHome, type IsolatedCodexHome } from "../helpers/isolated-codex-home";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { fixturePath } from "../helpers/repo-root";

let testDir = "";
let previousHome: string | undefined;
let previousBin: string | undefined;
let previousArgsFile: string | undefined;
let isolatedCodexHome: IsolatedCodexHome | null = null;
let argsFile = "";
let methodsFile = "";

const callerKey = "agy-fixture-caller-key";
const fixtureBearer = `Bearer ${callerKey}`;
function agyHeaders(headers?: HeadersInit): Headers {
  const result = new Headers(headers);
  if (!result.has("authorization")) result.set("authorization", fixtureBearer);
  if (!result.has("session_id") && !result.has("thread-id")) {
    result.set("session_id", crypto.randomUUID());
  }
  return result;
}
const fetch = (input: URL, init: RequestInit) => globalThis.fetch(input, { ...init, headers: agyHeaders(init.headers) });

const shellLiteral = (value: string): string => "'" + value.replaceAll("'", "'\"'\"'") + "'";

beforeEach(() => {
  previousHome = process.env.OPENCODEX_HOME;
  previousBin = process.env.OPENCODEX_AGY_BIN;
  previousArgsFile = process.env.AGY_FAKE_ARGS_FILE;
  isolatedCodexHome = installIsolatedCodexHome("ocx-agy-acp-codex-");
  testDir = mkdtempSync(join(tmpdir(), "ocx-agy-acp-server-$fixture' space-"));
  process.env.OPENCODEX_HOME = join(testDir, "home");
  argsFile = join(testDir, "args.jsonl");
  methodsFile = join(testDir, "methods.txt");
  // The child gets a scoped environment, so the launch log path is baked into the wrapper; a variable
  // set on this process would (correctly) never reach it.
  process.env.AGY_FAKE_ARGS_FILE = "must-not-reach-the-child";
  const wrapper = join(testDir, "agy");
  writeFileSync(wrapper, `#!/bin/sh
AGY_FAKE_INIT_GATE=${shellLiteral(join(testDir, "init-gate"))} AGY_FAKE_ARGS_FILE=${shellLiteral(argsFile)} AGY_FAKE_METHODS_FILE=${shellLiteral(methodsFile)} AGY_FAKE_VERSION_FILE=${shellLiteral(join(testDir, "version.json"))} AGY_FAKE_IMAGE_CAPABILITY_FILE=${shellLiteral(join(testDir, "image-capability"))} AGY_FAKE_MISSING_SESSION_FILE=${shellLiteral(join(testDir, "missing-session"))} exec ${shellLiteral(process.execPath)} ${shellLiteral(fixturePath("agy-acp/fake-agy.ts"))} "$@"
`);
  chmodSync(wrapper, 0o755);
  process.env.OPENCODEX_AGY_BIN = wrapper;
});

afterEach(() => {
  for (const [key, value] of [["OPENCODEX_HOME", previousHome], ["OPENCODEX_AGY_BIN", previousBin], ["AGY_FAKE_ARGS_FILE", previousArgsFile]] as const) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
  isolatedCodexHome?.restore();
  isolatedCodexHome = null;
  if (testDir) removeTreeWithRetry(testDir);
});

function config(): OcxConfig {
  return {
    port: 0,
    hostname: "127.0.0.1",
    defaultProvider: "antigravity-acp",
    apiKeys: [{ id: "agy-fixture", name: "AGY fixture", key: callerKey, createdAt: "2026-01-01T00:00:00.000Z" }],
    providers: {
      "antigravity-acp": { adapter: "agy-acp", baseUrl: "https://antigravity.google/docs/cli/acp", models: ["gemini-3.8-flash", "gemini-4-argon"], liveModels: false },
    },
  } as OcxConfig;
}

const model = "antigravity-acp/gemini-4-argon";
const responsesBody = { model, stream: true, input: [{ role: "user", content: [{ type: "input_text", text: "hello" }] }] };
const body = JSON.stringify(responsesBody);
const turnMetadata = "x-codex-turn-metadata";
const memoryMetadata = JSON.stringify({ request_kind: "memory" });
const spawnMetadata = JSON.stringify({ subagent_kind: "thread_spawn" });
const compactionMetadata = (trigger: "auto" | "manual") => JSON.stringify({ request_kind: "compaction", compaction: { trigger } });
const interactiveOnlyError = { error: { type: "permission_error", code: "agy_acp_interactive_only" } };

function recordedLaunches(): string[][] {
  if (!existsSync(argsFile)) return [];
  return readFileSync(argsFile, "utf8").trim().split("\n").map(line => JSON.parse(line).args);
}

function withHistoryImportSetting(setting: "0" | undefined, run: () => Promise<void> | void): Promise<void> {
  const key = "OPENCODEX_AGY_IMPORT_HISTORY";
  const previous = process.env[key];
  if (setting === undefined) delete process.env[key]; else process.env[key] = setting;
  return Promise.resolve().then(run).finally(() => {
    if (previous === undefined) delete process.env[key]; else process.env[key] = previous;
  });
}

const WEBSOCKET_FRAME_TIMEOUT_MS = 15_000;
const WEBSOCKET_TEST_TIMEOUT_MS = 20_000;
const terminalFrameTypes = ["response.completed", "response.failed", "error"];

async function responsesWebSocketTurn(base: string | URL, payload: unknown, headers: Record<string, string> = {}, followUps: unknown[] = [], beforeFollowUp?: () => Promise<void>) {
  const socket = new WebSocket(new URL("/v1/responses", base).href.replace(/^http/, "ws"), { headers: Object.fromEntries(agyHeaders(headers)) } as unknown as string[]);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let text = "";
  try {
    return await new Promise<{ text: string; terminal: { type: string } }>((resolve, reject) => {
      timer = setTimeout(() => reject(new Error("no terminal frame")), WEBSOCKET_FRAME_TIMEOUT_MS);
      socket.onerror = () => reject(new Error("websocket error"));
      socket.onclose = () => reject(new Error("websocket closed before terminal frame"));
      socket.onopen = () => {
        try { socket.send(JSON.stringify(payload)); } catch (error) { reject(error); }
      };
      socket.onmessage = async event => {
        try {
          const raw = String(event.data);
          text += raw;
          const terminal = JSON.parse(raw) as { type: string };
          if (terminal.type === "response.completed" && followUps.length) {
            const next = followUps.shift();
            await beforeFollowUp?.();
            socket.send(JSON.stringify(next));
          } else if (terminalFrameTypes.includes(terminal.type)) resolve({ text, terminal });
        } catch (error) { reject(error); }
      };
    });
  } finally {
    clearTimeout(timer);
    socket.close();
  }
}

describe.skipIf(process.platform === "win32")("antigravity-acp through the server", () => {
  test("ordinary first turn creates once via the Pi session-id and subsequent turns resume", async () => {
    saveConfig({ ...config(), apiKeys: [] });
    const server = startServer(0);
    try {
      const sessionId = crypto.randomUUID();
      const responses = new URL("/v1/responses", server.url);
      const send = async (payload = responsesBody) => (await globalThis.fetch(responses, {
        method: "POST", headers: { "content-type": "application/json", "session-id": sessionId, authorization: fixtureBearer },
        body: JSON.stringify({ ...payload, prompt_cache_key: sessionId }), redirect: "error",
      })).text();
      const results = await Promise.all([send(), send()]);
      expect(results.map(text => text.includes("response.completed") ? "completed" : text)).toContain("completed");
      expect(results.filter(text => text.includes("response.completed"))).toHaveLength(1);
      const next = { ...responsesBody, input: [...responsesBody.input,
        { role: "assistant", content: [{ type: "output_text", text: "fake acp answer for gemini-4-argon" }] },
        { role: "user", content: [{ type: "input_text", text: "continue" }] },
      ] };
      expect(await send(next)).toContain("response.completed");
      expect(readFileSync(methodsFile, "utf8").trim().split("\n").filter(method => method.startsWith("session/")))
        .toEqual(["session/new", "session/set_config_option", "session/prompt", "session/resume", "session/set_config_option", "session/prompt"]);
    } finally { await server.stop(true); }
  });

  test("native image turns resume after restart without resending the old image", async () => {
    const cfg = config();
    // A provider saved before this change may still carry the old static text-only hint.
    cfg.providers["antigravity-acp"]!.inputModalities = ["text"];
    saveConfig({ ...cfg, visionSidecar: { enabled: false } });
    writeFileSync(join(testDir, "image-capability"), "");
    let server = startServer(0);
    try {
      const sessionId = crypto.randomUUID();
      const send = async (input: unknown[]) => (await fetch(new URL("/v1/responses", server.url), {
        method: "POST", headers: { "content-type": "application/json", session_id: sessionId },
        body: JSON.stringify({ ...responsesBody, input }),
      })).text();
      const first = { role: "user", content: [
        { type: "input_text", text: "fixture expect native image" },
        { type: "input_image", image_url: "data:image/png;base64,AQ==" },
      ] };
      const tail = [
        { role: "assistant", content: "fake acp answer for gemini-4-argon" },
        { role: "user", content: "fixture expect new text only" },
      ];
      expect(await send([first])).toContain("response.completed");
      await server.stop(true);
      resetVisionDescriptionCache();
      server = startServer(0);
      const edited = { ...first, content: [first.content[0]!, { type: "input_image", image_url: "data:image/png;base64,Ag==" }] };
      expect(await send([edited, ...tail])).toContain("agy_acp_session_conflict");
      expect(await send([first, ...tail])).toContain("response.completed");
      expect(readFileSync(methodsFile, "utf8").trim().split("\n")
        .filter(method => ["session/new", "session/prompt", "session/resume"].includes(method)))
        .toEqual(["session/new", "session/prompt", "session/resume", "session/prompt"]);
    } finally { await server.stop(true); }
  });

  test("image description fallback preserves the original cursor and only describes new images", async () => {
    const cfg = config();
    cfg.providers["fixture-vision"] = { adapter: "openai-chat", baseUrl: "https://vision-fixture.invalid/v1",
      models: ["fixture-image-model"], inputModalities: ["text", "image"] };
    saveConfig({ ...cfg, visionSidecar: { enabled: true, backend: "routed", model: "fixture-vision/fixture-image-model" } });
    const realFetch = globalThis.fetch;
    const described: string[] = [];
    const mock = spyOn(globalThis, "fetch").mockImplementation((async (input, init) => {
      if (new Headers(init?.headers).get("x-opencodex-vision-describe") !== "1") return realFetch(input, init);
      const body = JSON.parse(String(init?.body));
      described.push(body.messages[1].content.find((part: { type: string }) => part.type === "image_url").image_url.url);
      return Response.json({ choices: [{ message: { content: `fixture projected image ${described.length}` } }] });
    }) as typeof fetch);
    let server = startServer(0);
    try {
      const sessionId = crypto.randomUUID();
      const send = async (input: unknown[]) => (await fetch(new URL("/v1/responses", server.url), {
        method: "POST", headers: { "content-type": "application/json", session_id: sessionId },
        body: JSON.stringify({ ...responsesBody, input }),
      })).text();
      const image = (data: string) => ({ role: "user", content: [
        { type: "input_text", text: "fixture expect projected image" }, { type: "input_image", image_url: `data:image/png;base64,${data}` },
      ] });
      const first = image("AQ==");
      expect(await send([first])).toContain("response.completed");
      await server.stop(true);
      resetVisionDescriptionCache();
      server = startServer(0);
      const answer = { role: "assistant", content: "fake acp answer for gemini-4-argon" };
      expect(await send([first, answer, image("Ag==")])).toContain("response.completed");
      expect(described).toEqual(["data:image/png;base64,AQ==", "data:image/png;base64,Ag=="]);
      expect(readFileSync(methodsFile, "utf8").trim().split("\n")
        .filter(method => ["session/new", "session/prompt", "session/resume"].includes(method)))
        .toEqual(["session/new", "session/prompt", "session/resume", "session/prompt"]);
    } finally { mock.mockRestore(); await server.stop(true); resetVisionDescriptionCache(); }
  });

  test("a CLI that does not advertise image input refuses the prompt instead of omitting the image", async () => {
    saveConfig({ ...config(), visionSidecar: { enabled: false } });
    const server = startServer(0);
    try {
      const res = await fetch(new URL("/v1/responses", server.url), {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ ...responsesBody, input: [{ role: "user", content: [
          { type: "input_text", text: "read the image" }, { type: "input_image", image_url: "data:image/png;base64,AQ==" },
        ] }] }),
      });
      const text = await res.text();
      expect(text).toContain("unsupported_input_modality");
      expect(text).toContain("did not advertise image input");
      expect(readFileSync(methodsFile, "utf8")).not.toContain("session/prompt");
    } finally { await server.stop(true); }
  });

  test("a legacy description-based cursor still accepts the exact earlier text", async () => {
    saveConfig({ ...config(), visionSidecar: { enabled: false } });
    const server = startServer(0);
    try {
      const sessionId = crypto.randomUUID();
      const send = async (input: unknown[]) => (await fetch(new URL("/v1/responses", server.url), {
        method: "POST", headers: { "content-type": "application/json", session_id: sessionId },
        body: JSON.stringify({ ...responsesBody, input }),
      })).text();
      const caption = "[Image content — described by a vision model because you cannot see images directly:\nFixture fan display]";
      const historical = (text: string) => ({ role: "user", content: [
        { type: "input_text", text: "read this" }, { type: "input_text", text },
      ] });
      expect(await send([historical(caption)])).toContain("response.completed");
      resetVisionDescriptionCache();
      const tail = [{ role: "assistant", content: "fake acp answer for gemini-4-argon" }, { role: "user", content: "continue" }];
      expect(await send([historical(caption + "."), ...tail])).toContain("agy_acp_session_conflict");
      expect(await send([historical(caption), ...tail])).toContain("response.completed");
      expect(readFileSync(methodsFile, "utf8").trim().split("\n")
        .filter(method => ["session/new", "session/prompt", "session/resume"].includes(method)))
        .toEqual(["session/new", "session/prompt", "session/resume", "session/prompt"]);
    } finally { await server.stop(true); }
  });

  test("default history import uses more than the ordinary send budget, hides ACKs and resumes", () => withHistoryImportSetting(undefined, async () => {
    saveConfig(config());
    const server = startServer(0);
    try {
      const sessionId = crypto.randomUUID();
      const send = async (input: unknown[]) => (await fetch(new URL("/v1/responses", server.url), {
        method: "POST", headers: { "content-type": "application/json", session_id: sessionId },
        body: JSON.stringify({ ...responsesBody, input }),
      })).text();
      const input = [
        { role: "user", content: [{ type: "input_text", text: "档案".repeat(226_000) }] },
        { role: "assistant", content: [{ type: "output_text", text: "previous reply" }] },
        ...responsesBody.input,
      ];
      const result = await send(input);
      expect(result).toContain("response.completed");
      expect(result).toContain("fake acp answer for gemini-4-argon");
      expect(result).not.toContain("OCX_HISTORY_RECEIVED");
      const followUp = await send([...input, { role: "assistant", content: [{ type: "output_text", text: "fake acp answer for gemini-4-argon" }] },
        { role: "user", content: [{ type: "input_text", text: "follow-up" }] }]);
      expect(followUp).toContain("response.completed");
      const methods = readFileSync(methodsFile, "utf8").trim().split("\n");
      expect(methods.filter(method => method === "session/new" || method === "session/resume")).toEqual(["session/new", "session/resume"]);
      expect(methods.filter(method => method === "session/prompt")).toHaveLength(12);
    } finally { await server.stop(true); }
  }), 20_000);

  test("a missing bound session automatically reimports the supplied Pi history within the ingress budget", () => withHistoryImportSetting(undefined, async () => {
    saveConfig(config());
    const server = startServer(0);
    const headers = { "content-type": "application/json", session_id: crypto.randomUUID() };
    const send = async (input: unknown[], retryCount?: string) => (await fetch(new URL("/v1/responses", server.url), {
      method: "POST", headers: { ...headers, ...(retryCount === undefined ? {} : { "x-stainless-retry-count": retryCount }) },
      body: JSON.stringify({ ...responsesBody, input }),
    })).text();
    const answer = { role: "assistant", content: "fake acp answer for gemini-4-argon" };
    const input = [
      { role: "user", content: "The conversation history before this point was compacted into the following summary:\n\n<summary>\nSynthetic checkpoint\n</summary>" },
      { role: "user", content: "earlier request that produced an image" },
      { type: "function_call", call_id: "call_recovery_image", name: "fixture", arguments: "{}" },
      { type: "function_call_output", call_id: "call_recovery_image", output: [
        { type: "input_text", text: "fixture expect native image" },
        { type: "input_image", image_url: "data:image/png;base64,AQ==" },
      ] },
      { role: "user", content: "档案".repeat(226_000) },
      { role: "assistant", content: "earlier response" },
      ...responsesBody.input,
    ];
    const missing = join(testDir, "missing-session");
    const methods = () => readFileSync(methodsFile, "utf8").trim().split("\n").filter(method => /session\/(new|resume|load|prompt)$/.test(method));
    try {
      writeFileSync(join(testDir, "image-capability"), "");
      expect(await send(input)).toContain("response.completed");
      const before = methods().length;
      writeFileSync(missing, "");
      const continuation = [...input, answer, { role: "user", content: "new question after missing session" }];
      expect(await send(continuation, "1")).toContain("agy_acp_session_resume_failed");
      expect(methods().slice(before)).toEqual(["session/resume", "session/load"]);
      const result = await send(continuation);
      expect(result).toContain("response.completed");
      expect(result).toContain("fake acp answer for gemini-4-argon");
      expect(result).not.toContain("OCX_HISTORY_RECEIVED");
      expect(methods().slice(before + 2)).toEqual(["session/resume", "session/load", "session/new", ...Array(11).fill("session/prompt")]);
      unlinkSync(missing);
      expect(await send([...continuation, answer, { role: "user", content: "continue normally" }])).toContain("response.completed");
      expect(methods().slice(-2)).toEqual(["session/resume", "session/prompt"]);
    } finally { await server.stop(true); }
  }), 20_000);

  test.each([true, false])("first ACP import preserves Pi compaction history and binds once (retained turns: %s)", retained => withHistoryImportSetting(undefined, async () => {
    saveConfig({ ...config(), apiKeys: [] });
    const server = startServer(0);
    const thread = crypto.randomUUID();
    const summary = (text: string) => ({ role: "user", content: [{ type: "input_text",
      text: `The conversation history before this point was compacted into the following summary:\n\n<summary>\n${text}\n</summary>`,
    }] });
    const checkpoint = summary("Fixture summary from a previous provider.\n\n<read-files>\nfixture.ts\n</read-files>");
    const earlier = retained ? [
      { role: "user", content: "retained user message" },
      { type: "function_call", call_id: "call_kept", name: "fixture", arguments: "{}" },
      { type: "function_call_output", call_id: "call_kept", output: "retained tool result" },
      { role: "assistant", content: "retained answer" },
    ] : [];
    const input = [checkpoint, ...earlier, ...responsesBody.input];
    const send = async (items: unknown[], sessionId = thread, retry = "0") => (await globalThis.fetch(new URL("/v1/responses", server.url), {
      method: "POST", headers: { "content-type": "application/json", "session-id": sessionId, "x-stainless-retry-count": retry },
      body: JSON.stringify({ ...responsesBody, input: items, prompt_cache_key: sessionId }),
    })).text();
    try {
      expect(await send(input, "", "0")).toContain("agy_acp_session_identity_required");
      expect(await send(input, thread, "1")).toContain("agy_acp_session_unbound");
      expect(recordedLaunches()).toEqual([]);
      const result = await send(input);
      expect(result).toContain("response.completed");
      expect(result).not.toContain("OCX_HISTORY_RECEIVED");
      const tail = [{ role: "assistant", content: "fake acp answer for gemini-4-argon" }, { role: "user", content: "follow-up" }];
      expect(await send([summary("different unverified summary"), ...input.slice(1), ...tail])).toContain("agy_acp_session_conflict");
      expect(await send([...input, ...tail])).toContain("response.completed");
      expect(readFileSync(methodsFile, "utf8").trim().split("\n").filter(method => /session\/(new|resume|prompt)/.test(method)))
        .toEqual(["session/new", "session/prompt", "session/prompt", "session/resume", "session/prompt"]);
    } finally { await server.stop(true); }
  }), 20_000);

  test("Responses imports a Pi-shaped historical tool image and resumes without replaying it", () => withHistoryImportSetting(undefined, async () => {
    saveConfig(config());
    const headers = { "content-type": "application/json", "session-id": crypto.randomUUID(), authorization: fixtureBearer };
    const image = { type: "input_image", image_url: "data:image/png;base64,AQ==" };
    const input = [
      { role: "user", content: "old question" },
      { type: "function_call", call_id: "call_image", name: "fixture", arguments: "{}" },
      { type: "function_call_output", call_id: "call_image", output: [
        { type: "input_text", text: "fixture expect native image" }, image, { type: "input_text", text: "text after image" },
      ] },
      { role: "assistant", content: "old reply" },
      ...responsesBody.input,
    ];
    const send = async (server: ReturnType<typeof startServer>, messages: unknown[]) => (await globalThis.fetch(new URL("/v1/responses", server.url), {
      method: "POST", headers, body: JSON.stringify({ ...responsesBody, input: messages }),
    })).text();
    let server = startServer(0);
    try {
      const refused = await send(server, input);
      expect(refused).toContain("agy_acp_history_unsupported");
      expect(refused).toContain("did not advertise image input");
      expect(readFileSync(methodsFile, "utf8").trim()).toBe("initialize");
      writeFileSync(join(testDir, "image-capability"), "");
      const imported = await send(server, input);
      expect(imported).toContain("response.completed");
      expect(imported).not.toContain("OCX_HISTORY_RECEIVED");
      await server.stop(true);
      server = startServer(0);
      const tail = [{ role: "assistant", content: "fake acp answer for gemini-4-argon" },
        { role: "user", content: "fixture expect new text only" }];
      const changed = input.map(item => item.type === "function_call_output" ? { ...item, output: [
        ...item.output!.slice(0, 1), { ...image, image_url: "data:image/png;base64,Ag==" }, ...item.output!.slice(2),
      ] } : item);
      expect(await send(server, [...changed, ...tail])).toContain("agy_acp_session_conflict");
      expect(await send(server, [...input, ...tail])).toContain("response.completed");
      const methods = readFileSync(methodsFile, "utf8").trim().split("\n");
      expect(methods.filter(method => /session\/(new|resume|prompt)/.test(method)))
        .toEqual(["session/new", "session/prompt", "session/prompt", "session/resume", "session/prompt"]);
    } finally { await server.stop(true); }
  }), 20_000);

  test("legacy creation header vetoes history import on translated HTTP and WebSocket requests", () => withHistoryImportSetting(undefined, async () => {
    saveConfig({ ...config(), websockets: true });
    const server = startServer(0);
    try {
      const messages = [{ role: "user", content: "old question" }, { role: "assistant", content: "old answer" },
        { role: "user", content: "new question" }];
      const headers = { "content-type": "application/json", "thread-id": "agy-legacy-header", "x-opencodex-agy-new-session": "true" };
      for (const path of ["/v1/chat/completions", "/v1/messages"]) {
        const result = await fetch(new URL(path, server.url), {
          method: "POST", headers, body: JSON.stringify({ model, messages, ...(path === "/v1/messages" ? { max_tokens: 256 } : {}) }),
        });
        expect(result.status).toBeGreaterThanOrEqual(400);
        await result.text();
        expect(recordedLaunches()).toEqual([]);
      }
      const ws = await responsesWebSocketTurn(server.url, { ...responsesBody, type: "response.create", input: messages }, headers);
      expect(ws.text).toContain("agy_acp_session_unbound");
      expect(recordedLaunches()).toEqual([]);
    } finally { await server.stop(true); }
  }), WEBSOCKET_TEST_TIMEOUT_MS);

  test("default history import accepts Chat Completions without special client metadata", () => withHistoryImportSetting(undefined, async () => {
    saveConfig(config());
    const server = startServer(0);
    try {
      const response = await fetch(new URL("/v1/chat/completions", server.url), {
        method: "POST", headers: { "content-type": "application/json", "thread-id": crypto.randomUUID() },
        body: JSON.stringify({ model, messages: [{ role: "user", content: "old question" },
          { role: "assistant", content: "old answer" }, { role: "user", content: "new question" }] }),
      });
      expect(response.status).toBe(200);
      expect(await response.text()).toContain("fake acp answer for gemini-4-argon");
      const methods = readFileSync(methodsFile, "utf8").trim().split("\n");
      expect(methods.filter(method => method === "session/new" || method === "session/prompt")).toEqual(["session/new", "session/prompt", "session/prompt"]);
    } finally { await server.stop(true); }
  }));

  test("default history import accepts a Messages client with a stable thread ID", () => withHistoryImportSetting(undefined, async () => {
    saveConfig(config());
    const server = startServer(0);
    try {
      const send = async (messages: unknown[]) => fetch(new URL("/v1/messages", server.url), {
        method: "POST", headers: { "content-type": "application/json", "thread-id": "agy-messages-import" },
        body: JSON.stringify({ model, max_tokens: 256, messages }),
      });
      const messages = [{ role: "user", content: "old question" }, { role: "assistant", content: "old answer" },
        { role: "user", content: "new question" }];
      const response = await send(messages);
      expect(response.status).toBe(200);
      expect(await response.text()).toContain("fake acp answer for gemini-4-argon");
      const next = await send([...messages, { role: "assistant", content: "fake acp answer for gemini-4-argon" },
        { role: "user", content: "follow up" }]);
      expect(next.status).toBe(200);
      expect(await next.text()).toContain("fake acp answer for gemini-4-argon");
      const methods = readFileSync(methodsFile, "utf8").trim().split("\n");
      expect(methods.filter(method => ["session/new", "session/prompt", "session/resume"].includes(method)))
        .toEqual(["session/new", "session/prompt", "session/prompt", "session/resume", "session/prompt"]);
    } finally { await server.stop(true); }
  }));

  test("history import refuses old file references before running the CLI, even after bridge normalization", () => withHistoryImportSetting(undefined, async () => {
    saveConfig(config());
    const server = startServer(0);
    try {
      const responses = await fetch(new URL("/v1/responses", server.url), {
        method: "POST", headers: { "content-type": "application/json", "thread-id": "agy-old-file-response" },
        body: JSON.stringify({ ...responsesBody, input: [
          { role: "user", content: [{ type: "input_text", text: "old question" }, { type: "input_file", file_id: "file_fixture" }] },
          { role: "assistant", content: "old answer" }, ...responsesBody.input,
        ] }),
      });
      expect(await responses.text()).toContain("unsupported_input_modality");
      const messages = await fetch(new URL("/v1/messages", server.url), {
        method: "POST", headers: { "content-type": "application/json", "thread-id": "agy-old-document-messages" },
        body: JSON.stringify({ model, max_tokens: 256, messages: [
          { role: "user", content: [{ type: "text", text: "old question" }, { type: "document", source: { type: "url", url: "https://example.invalid/document.pdf" } }] },
          { role: "assistant", content: "old answer" }, { role: "user", content: "new question" },
        ] }),
      });
      expect(await messages.text()).toContain("This ACP import requires complete text history");
      expect(recordedLaunches()).toEqual([]);
    } finally { await server.stop(true); }
  }));

  test("the operator can disable default history import", () => withHistoryImportSetting("0", async () => {
    saveConfig(config());
    const server = startServer(0);
    try {
      const response = await fetch(new URL("/v1/responses", server.url), {
        method: "POST", headers: { "content-type": "application/json", "thread-id": crypto.randomUUID() },
        body: JSON.stringify({ ...responsesBody, input: [{ role: "user", content: "old question" },
          { role: "assistant", content: "old answer" }, ...responsesBody.input] }),
      });
      expect(await response.text()).toContain("agy_acp_session_unbound");
      expect(recordedLaunches()).toEqual([]);
    } finally { await server.stop(true); }
  }));

  test("history import stops on bad ACK and the same thread cannot create a second session", () => withHistoryImportSetting(undefined, async () => {
    saveConfig(config());
    const server = startServer(0);
    try {
      const sessionId = crypto.randomUUID();
      const input = [{ role: "user", content: "fixture bad history acknowledgement" }, { role: "assistant", content: "previous reply" }, ...responsesBody.input];
      const send = async (headers: Record<string, string> = {}) => (await fetch(new URL("/v1/responses", server.url), {
        method: "POST", headers: { "content-type": "application/json", session_id: sessionId, ...headers },
        body: JSON.stringify({ ...responsesBody, input }),
      })).text();
      expect(await send({ "x-stainless-retry-count": "1" })).toContain("agy_acp_session_unbound");
      expect(recordedLaunches()).toEqual([]);
      const result = await send();
      expect(result).toContain("agy_acp_history_import_failed");
      expect(result).not.toContain("do not relay this history reply");
      expect(await send()).toContain("agy_acp_session_conflict");
      const methods = readFileSync(methodsFile, "utf8").trim().split("\n");
      expect(methods.filter(method => method === "session/new" || method === "session/prompt")).toEqual(["session/new", "session/prompt"]);
    } finally { await server.stop(true); }
  }));

  test.each(["chat/completions", "messages"])("%s preserves trusted history failure details and retry veto", endpoint => withHistoryImportSetting(undefined, async () => {
    saveConfig(config());
    const server = startServer(0);
    try {
      for (const stream of [false, true]) for (const [marker, status, detail] of [
        ["fixture bad history acknowledgement", 502, "partial session will not be retried"],
        ["fixture low remaining context", 400, "too little active context"],
      ] as const) {
        const response = await fetch(new URL(`/v1/${endpoint}`, server.url), {
          method: "POST", headers: { "content-type": "application/json", "thread-id": crypto.randomUUID() },
          body: JSON.stringify({ model, max_tokens: 256, stream, messages: [
            { role: "user", content: marker }, { role: "assistant", content: "old answer" }, { role: "user", content: "unsent" },
          ] }),
        });
        const text = await response.text();
        expect(text).toContain(detail);
        expect(text).not.toContain("do not relay this history reply");
        if (stream && response.status === 200) expect(text).toContain('"retryable":false');
        else {
          expect(response.status).toBe(status);
          expect(response.headers.get("x-should-retry")).toBe("false");
        }
      }
      expect(readFileSync(methodsFile, "utf8").split("\n").filter(m => m === "session/prompt")).toHaveLength(4);
    } finally { await server.stop(true); }
  }));

  test("an interrupted Messages import reports a terminal error and cannot resend any part", () => withHistoryImportSetting(undefined, async () => {
    saveConfig(config());
    const server = startServer(0);
    try {
      const send = async () => fetch(new URL("/v1/messages", server.url), {
        method: "POST", headers: { "content-type": "application/json", "thread-id": "agy-interrupted-messages" },
        body: JSON.stringify({ model, max_tokens: 256, messages: [
          { role: "user", content: "fixture ACP exits during history" }, { role: "assistant", content: "old answer" },
          { role: "user", content: "current question must not be sent" },
        ] }),
      });
      const response = await send();
      expect(response.status).toBe(502);
      expect(await response.json()).toMatchObject({ retryable: false, error: { type: "api_error", message: expect.stringContaining("partial session will not be retried") } });
      const retry = await send();
      expect(retry.status).toBe(400); // Messages maps the Responses invalid-request terminal to 400.
      await retry.text();
      const methods = readFileSync(methodsFile, "utf8").trim().split("\n");
      expect(methods.filter(method => ["session/new", "session/prompt", "session/resume"].includes(method)))
        .toEqual(["session/new", "session/prompt"]);
    } finally { await server.stop(true); }
  }));

  test("no session/new for malformed summaries, replay, background, or orphan tool output, even with the old header", async () => {
    saveConfig({ ...config(), apiKeys: [] });
    const server = startServer(0);
    try {
      const send = async (payload: unknown, id?: string) => (await globalThis.fetch(new URL("/v1/responses", server.url), {
        method: "POST", headers: { "content-type": "application/json", authorization: fixtureBearer,
          "x-opencodex-agy-new-session": "true", ...(id ? { "session-id": id } : {}) }, body: JSON.stringify(payload),
      })).text();
      const sessionId = crypto.randomUUID();
      const summaryInstruction = "You are a context summarization assistant. Your task is to read a conversation between a user and an AI assistant, then produce a structured summary following the exact format specified.\n\nDo NOT continue the conversation. Do NOT respond to any questions in the conversation. ONLY output the structured summary.";
      const summary = { ...responsesBody, input: [
        { role: "system", content: [{ type: "input_text", text: summaryInstruction }] },
        { role: "user", content: [{ type: "input_text", text: "<conversation>\nSynthetic history\n</conversation>" }] },
      ] };
      expect(await send(summary)).toContain("agy_acp_session_identity_required");
      for (const payload of [
        summary,
        { ...summary, instructions: summaryInstruction, input: summary.input.slice(1) },
        { ...responsesBody, input: [{ role: "user", content: [{ type: "input_text", text: "The conversation history before this point was compacted into the following summary:\n\n<summary>Historical fixture</summary>" }] }] },
        { ...responsesBody, background: true },
        { ...responsesBody, previous_response_id: "resp_fixture" },
        { ...responsesBody, conversation: "fixture" },
        { ...responsesBody, metadata: { retry: "true" } },
        { ...responsesBody, metadata: { request_kind: "compaction" } },
        { ...responsesBody, input: [...responsesBody.input, { type: "item_reference", id: "item_fixture" }] },
        { ...responsesBody, input: [...responsesBody.input, { type: "function_call_output", call_id: "call_fixture", output: "done" }] },
        { ...responsesBody, input: [...responsesBody.input, ...responsesBody.input] },
      ]) expect(await send(payload, sessionId)).not.toContain("response.completed");
      expect(recordedLaunches()).toEqual([]);
      expect(await send(responsesBody, sessionId)).toContain("response.completed");
    } finally { await server.stop(true); }
  });

  test.each(["delayed", "split-turn", "assistant-only"])("isolated summaries allow two verified compactions and resume (%s)", async variant => {
    saveConfig({ ...config(), apiKeys: [] });
    const server = startServer(0);
    const thread = crypto.randomUUID();
    const user = (text: string) => ({ role: "user", content: [{ type: "input_text", text }] });
    const reply = { role: "assistant", content: [{ type: "output_text", text: "fake acp answer for gemini-4-argon" }] };
    const instructions = "You are a context summarization assistant. Your task is to read a conversation between a user and an AI assistant, then produce a structured summary following the exact format specified.\n\nDo NOT continue the conversation. Do NOT respond to any questions in the conversation. ONLY output the structured summary.";
    const summaryInput = (i: number) => user(`<conversation>\n[User]: fixture summary source ${i}\n</conversation>\n\nThe messages above are a conversation to summarize. Create a structured context checkpoint summary that another LLM will use to continue the work.\n\nUse this EXACT format:`);
    const summaryText = (i: number) => `fixture summary ${i} for gemini-4-argon`;
    const projection = (text: string) => user(`The conversation history before this point was compacted into the following summary:\n\n<summary>\n${text}\n</summary>`);
    const send = async (payload: unknown, id?: string, retry = "0") => {
      const response = await globalThis.fetch(new URL("/v1/responses", server.url), {
        method: "POST", headers: { "content-type": "application/json", "x-stainless-retry-count": retry, ...(id ? { "session-id": id } : {}) }, body: JSON.stringify(payload),
      });
      return response.text();
    };
    const chat = (...input: unknown[]) => send({ model, stream: true, input, prompt_cache_key: thread }, thread);
    const creations = () => readFileSync(methodsFile, "utf8").split("\n").filter(x => x === "session/new").length;
    try {
      const u0 = user("first historical question");
      const u1 = user("first retained question");
      expect(await send({ model, input: [u0] }, thread, "1")).toContain("agy_acp_session_unbound");
      expect(await chat(u0)).toContain("response.completed");
      expect(await chat(u0, reply, u1)).toContain("response.completed");
      const request = { model, stream: true, store: false, input: [{ ...user(instructions), role: "system" }, summaryInput(1)] };
      expect(await send({ ...request, background: true })).not.toContain("response.completed");
      const summaries = await Promise.all([send(request), send(request)]);
      expect(summaries.filter(text => text.includes("response.completed"))).toHaveLength(1);
      expect(summaries.some(text => text.includes(summaryText(1)))).toBe(true);
      expect(creations()).toBe(2);
      const firstSummary = summaryText(1) + "\n\n<read-files>\nprevious.ts\n</read-files>";
      const s1 = projection(firstSummary);
      const u2 = user("first question after compression");
      const retained = variant === "assistant-only" ? [reply] : [u1, reply];
      expect(await chat(projection("forged summary"), ...retained, u2)).toContain("agy_acp_session_conflict");
      expect(await chat(s1, user("changed retained message"), reply, u2)).toContain("agy_acp_session_conflict");
      expect(await chat(s1, ...retained.slice(0, -1), { ...reply, content: [{ type: "output_text", text: "changed answer" }] }, u2)).toContain("agy_acp_session_conflict");
      expect(await send({ model, stream: true, background: true, input: [s1, ...retained, u2] }, thread)).not.toContain("response.completed");
      expect(await send({ model, stream: true, input: [s1, ...retained, u2] }, thread, "1")).toContain("agy_acp_session_conflict");
      expect(creations()).toBe(2);
      const now = Date.now.bind(Date);
      const clock = variant === "delayed" ? spyOn(Date, "now").mockImplementation(() => now() + 60 * 60_000) : undefined;
      const attempts = await Promise.all([chat(s1, ...retained, u2), chat(s1, ...retained, u2)]).finally(() => clock?.mockRestore());
      expect(attempts.filter(text => text.includes("response.completed"))).toHaveLength(1);
      expect(creations()).toBe(3);
      const u3 = user("second retained question");
      expect(await chat(s1, ...retained, u2, reply, u3)).toContain("response.completed");
      expect(creations()).toBe(3);
      expect(await send({ model, stream: true, instructions, input: [summaryInput(2)] })).toContain(summaryText(2));
      const splitPrefix = variant === "split-turn" ? `${firstSummary}\n\n---\n\n**Turn Context (split turn):**\n\n` : "";
      const s2 = projection(splitPrefix + summaryText(2) + "\n\n<read-files>\nsynthetic.ts\n</read-files>");
      const u4 = user("second question after compression");
      expect(await chat(s2, u3, reply, user("fixture uncertain prompt"))).not.toContain("response.completed");
      expect(await chat(s2, u3, reply, u4)).toContain("agy_acp_session_conflict");
      expect(creations()).toBe(5);
      // The old native ID is still bound. An ordinary append succeeds, and a later
      // genuinely different transcript can compact again using the new cursor.
      const uAfterFailure = user("ordinary follow-up on the prior ID");
      expect(await chat(s1, ...retained, u2, reply, u3, reply, uAfterFailure)).toContain("response.completed");
      expect(creations()).toBe(5);
      expect(await chat(s2, uAfterFailure, reply, u4)).toContain("response.completed");
      expect(await chat(s2, uAfterFailure, reply, u4, reply, user("ordinary follow-up"))).toContain("response.completed");
      expect(creations()).toBe(6);
    } finally { await server.stop(true); }
  });

  test.each(["retry", "oversized"])("an unbound standalone summary cannot start agy when %s", async variant => {
    saveConfig({ ...config(), apiKeys: [] });
    const server = startServer(0);
    try {
      const url = new URL("/v1/responses", server.url);
      const payload = { model, stream: true,
        instructions: "You are a context summarization assistant. Your task is to read a conversation between a user and an AI assistant, then produce a structured summary following the exact format specified.\n\nDo NOT continue the conversation. Do NOT respond to any questions in the conversation. ONLY output the structured summary.",
        input: [{ role: "user", content: `<conversation>\n[User]: fixture summary source 1${variant === "oversized" ? "a".repeat(2 * 1024 * 1024) : ""}\n</conversation>\n\nThe messages above are a conversation to summarize. Create a structured context checkpoint summary that another LLM will use to continue the work.\n\nUse this EXACT format:` }],
      };
      const response = await globalThis.fetch(url, { method: "POST", headers: {
        "content-type": "application/json", "x-stainless-retry-count": variant === "retry" ? "1" : "0",
      }, body: JSON.stringify(payload) });
      expect(await response.text()).toContain(variant === "retry" ? "agy_acp_session_identity_required" : "context_length_exceeded");
      expect(recordedLaunches()).toEqual([]);
    } finally { await server.stop(true); }
  });

  test.each(["Pi session-id", "namespaced thread-id", "empty preferred header"])("loopback first turns preserve %s", async identity => {
    saveConfig({ ...config(), apiKeys: [] });
    const server = startServer(0);
    try {
      const url = new URL("/v1/responses", server.url);
      const sessionId = crypto.randomUUID();
      const send = async (input: unknown, consent = false, id = sessionId) => {
        const headers = new Headers({ "content-type": "application/json" });
        if (identity === "namespaced thread-id") headers.set("thread-id", `${"project/".repeat(14)}${id}`);
        else if (identity === "empty preferred header") {
          headers.set("thread-id", "");
          headers.set("session_id", id);
        } else headers.set("session-id", id);
        if (consent) headers.set("x-opencodex-agy-new-session", "true");
        const response = await globalThis.fetch(url, { method: "POST", headers, body: JSON.stringify(input) });
        return await response.text();
      };
      expect(await send(responsesBody)).toContain("response.completed");
      expect(await send(responsesBody, true)).toContain("agy_acp_session_conflict");
      const next = { ...responsesBody, input: [...responsesBody.input,
        { role: "assistant", content: [{ type: "output_text", text: "fake acp answer for gemini-4-argon" }] },
        { role: "user", content: [{ type: "input_text", text: "continue" }] },
      ] };
      expect(await send(next, true, crypto.randomUUID())).toContain("agy_acp_session_unbound");
      expect(await send(next)).toContain("response.completed");
      const methods = readFileSync(methodsFile, "utf8").trim().split("\n");
      expect(methods.filter(method => method === "session/new" || method === "session/resume")).toEqual(["session/new", "session/resume"]);
    } finally { await server.stop(true); }
  });

  test.each([
    ["/v1/chat/completions", { model, messages: [{ role: "user", content: "hello" }] }],
    ["/v1/messages", { model, max_tokens: 1024, messages: [{ role: "user", content: "hello" }] }],
    ["/api/chat", { model, messages: [{ role: "user", content: "hello" }] }],
    [`/v1beta/models/${model}:generateContent`, { contents: [{ role: "user", parts: [{ text: "hello" }] }] }],
  ] as const)("%s cannot create a session when ingress marks the request as a retry", async (path, payload) => {
    saveConfig(config());
    const server = startServer(0);
    try {
      const response = await fetch(new URL(path, server.url), {
        method: "POST", headers: { "content-type": "application/json", "x-stainless-retry-count": "1" }, body: JSON.stringify(payload),
      });
      await response.text();
      expect(recordedLaunches()).toEqual([]);
    } finally { await server.stop(true); }
  });

  test("WebSocket upgrade retry header cannot authorize a new session", async () => {
    saveConfig({ ...config(), websockets: true });
    const server = startServer(0);
    try {
      const result = await responsesWebSocketTurn(server.url, { ...responsesBody, type: "response.create" }, {
        "thread-id": crypto.randomUUID(), "x-stainless-retry-count": "1",
      });
      expect(result.text).toContain("agy_acp_session_unbound");
      expect(recordedLaunches()).toEqual([]);
    } finally { await server.stop(true); }
  }, WEBSOCKET_TEST_TIMEOUT_MS);

  test("WebSocket ordinary first frame creates and subsequent frame resumes", async () => {
    saveConfig({ ...config(), websockets: true } as OcxConfig);
    const server = startServer(0);
    try {
      const first = { ...responsesBody, type: "response.create" };
      const second = { ...first, input: [...first.input,
        { role: "assistant", content: [{ type: "output_text", text: "fake acp answer for gemini-4-argon" }] },
        { role: "user", content: [{ type: "input_text", text: "continue" }] },
      ] };
      const result = await responsesWebSocketTurn(server.url, first, {
        "thread-id": crypto.randomUUID(), "x-opencodex-agy-new-session": "true",
      }, [second]);
      expect(result.terminal.type).toBe("response.completed");
      const methods = readFileSync(methodsFile, "utf8").trim().split("\n");
      expect(methods.filter(method => method === "session/new" || method === "session/resume")).toEqual(["session/new", "session/resume"]);
    } finally { await server.stop(true); }
  }, WEBSOCKET_TEST_TIMEOUT_MS);

  test("rotating a key neither transfers a binding nor lets an expired socket use the local binding", async () => {
    const cfg = config();
    const nextKey = "agy-rotation-fixture-next";
    const expiresAt = Date.now() + 60_000;
    cfg.apiKeys![0] = { ...cfg.apiKeys![0]!, key: nextKey, pendingRotation: {
      id: "fixture-rotation", key: callerKey, createdAt: new Date().toISOString(), expiresAt: new Date(expiresAt).toISOString(),
    } };
    saveConfig({ ...cfg, websockets: true });
    const server = startServer(0);
    const thread = crypto.randomUUID();
    const first = { ...responsesBody, type: "response.create" };
    const next = { ...first, input: [...first.input,
      { role: "assistant", content: [{ type: "output_text", text: "fake acp answer for gemini-4-argon" }] },
      { role: "user", content: [{ type: "input_text", text: "continue" }] },
    ] };
    const send = async (payload: unknown, headers: Record<string, string>) => (await globalThis.fetch(new URL("/v1/responses", server.url), {
      method: "POST", headers: { "content-type": "application/json", "thread-id": thread, ...headers }, body: JSON.stringify(payload),
    })).text();
    const now = Date.now.bind(Date);
    let expired = false;
    const clock = spyOn(Date, "now").mockImplementation(() => expired ? Math.max(now(), expiresAt + 1) : now());
    try {
      expect(await send(responsesBody, { "x-opencodex-agy-new-session": "true" })).toContain("response.completed");
      const newHeaders = { authorization: `Bearer ${nextKey}` };
      const result = await responsesWebSocketTurn(server.url, first, {
        "thread-id": thread, "x-opencodex-agy-new-session": "true",
      }, [next], async () => {
        expect(await send(next, { ...newHeaders, "x-stainless-retry-count": "1" })).toContain("agy_acp_session_unbound");
        expired = true;
      });
      expect(result.terminal.type).toBe("response.failed");
      expect(result.text).toContain("agy_acp_session_identity_required");
      expect(await send(next, { ...newHeaders, "x-stainless-retry-count": "1" })).toContain("agy_acp_session_unbound");
      const sessionMethods = () => readFileSync(methodsFile, "utf8").trim().split("\n")
        .filter(method => method === "session/new" || method === "session/resume");
      expect(sessionMethods()).toEqual(["session/new", "session/new"]);
      // The new principal may import a transcript it supplies, but must not resume either old binding.
      expect(await send(next, newHeaders)).toContain("response.completed");
      expect(sessionMethods()).toEqual(["session/new", "session/new", "session/new"]);
      expect(await send({ ...next, input: [...next.input,
        { role: "assistant", content: [{ type: "output_text", text: "fake acp answer for gemini-4-argon" }] },
        { role: "user", content: [{ type: "input_text", text: "after rotation" }] },
      ] }, newHeaders)).toContain("response.completed");
      expect(sessionMethods()).toEqual(["session/new", "session/new", "session/new", "session/resume"]);
    } finally {
      clock.mockRestore();
      await server.stop(true);
    }
  }, WEBSOCKET_TEST_TIMEOUT_MS);

  test("catalog refresh does not launch agy or create a background ACP session", async () => {
    const { fetchProviderModels } = await import("../../src/codex/catalog/provider-models");
    const name = "antigravity-acp";
    const prov = { ...config().providers[name]!, liveModels: true, models: ["gemini-configured"] };
    saveConfig(config());
    expect((await fetchProviderModels(name, prov, 0)).map(row => row.id)).toEqual(["gemini-configured"]);
    expect(recordedLaunches()).toEqual([]);
  });

  test.each([
    ["old version", "1.5.2\n", 0, "found 1.5.2"],
    ["unparseable version", "unknown\n", 0, "version could not be read"],
    ["version embedded in other text", "dependency 9.9.9\n", 0, "version could not be read"],
    ["nonzero exit", "1.5.10\n", 1, "version could not be read"],
  ])("refuses %s before launching ACP", async (_case, stdout, exitCode, diagnostic) => {
    writeFileSync(join(testDir, "version.json"), JSON.stringify({ stdout, exitCode }));
    saveConfig(config());
    const server = startServer(0);
    try {
      const response = await fetch(new URL("/v1/responses", server.url), { method: "POST", headers: { "content-type": "application/json" }, body });
      const text = await response.text();
      const launches = readFileSync(argsFile, "utf8").trim().split("\n").map(line => JSON.parse(line).args);
      expect(launches).toEqual([["--version"]]);
      expect(text).toContain("agy_acp_unavailable");
      expect(text).toContain(diagnostic);
    } finally {
      await server.stop(true);
    }
  });

  test("a loopback interactive turn streams the CLI's answer", async () => {
    saveConfig(config());
    const server = startServer(0);
    try {
      const response = await fetch(new URL("/v1/responses", server.url), { method: "POST", headers: { "content-type": "application/json" }, body });
      expect(response.status).toBe(200);
      const text = await response.text();
      expect(text).toContain("fake acp answer for gemini-4-argon");
      expect(text).toContain("response.completed");
      const launches = readFileSync(argsFile, "utf8").trim().split("\n").map(line => JSON.parse(line) as { args: string[]; cwd: string });
      expect(launches.map(l => l.args)).toEqual([["--version"], ["acp", "--sandbox"]]);
      // The session ran in a private workspace, not the proxy's home or cwd.
      expect(launches[1]!.cwd).toContain("ocx-agy-acp-");
      expect(launches[1]!.cwd.startsWith(process.env.OPENCODEX_HOME!)).toBe(false);
      // Removal after the reap is asserted deterministically in tests/adapters/agy-acp-adapter.test.ts.
    } finally {
      await server.stop(true);
    }
  });

  test("a Codex global effort does not block a model with no thought selector", async () => {
    saveConfig(config());
    const server = startServer(0);
    try {
      const response = await fetch(new URL("/v1/responses", server.url), {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ ...responsesBody, reasoning: { effort: "high" } }),
      });
      const text = await response.text();
      expect(text).toContain("fake acp answer for gemini-4-argon");
      expect(text).toContain("response.completed");
    } finally {
      await server.stop(true);
    }
  });

  test("an interactive turn publishes one attempt for its one guarded prompt send", async () => {
    saveConfig(config());
    const server = startServer(0);
    try {
      const response = await fetch(new URL("/v1/responses", server.url), { method: "POST", headers: { "content-type": "application/json" }, body });
      expect(response.status).toBe(200);
      expect(await response.text()).toContain("fake acp answer for gemini-4-argon");
    } finally {
      await server.stop(true);
    }
    const deadline = Date.now() + 5_000;
    while (readUsageEntries().length === 0 && Date.now() < deadline) await Bun.sleep(25);
    const rows = readUsageEntries();
    expect(rows).toHaveLength(1);
    expect(rows[0]!.attempts).toEqual([
      expect.objectContaining({ ordinal: 1, adapter: "agy-acp", sendCount: 1, status: 200, recoveryKinds: [] }),
    ]);
  });

  test("buffered reasoning arrives before an answer in the final output items", async () => {
    saveConfig(config());
    const server = startServer(0);
    try {
      const response = await fetch(new URL("/v1/responses", server.url), {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({
          ...JSON.parse(body.replace("hello", "fixture reasoning first")), reasoning: { summary: "auto" },
        }),
      });
      const completed = (await response.text()).split("\n").filter(line => line.startsWith("data: {"))
        .map(line => JSON.parse(line.slice("data: ".length))).find(event => event.type === "response.completed");
      expect(completed?.response.output.map((item: { type: string }) => item.type)).toEqual(["reasoning", "message"]);
      expect(completed?.response.output[0]?.summary).toEqual([{ type: "summary_text", text: "o" }]);
      expect(completed?.response.output[1]?.content).toEqual([expect.objectContaining({ type: "output_text", text: "short answer." })]);
    } finally {
      await server.stop(true);
    }
  });

  test("an ACP refusal ends Responses streaming with a non-retryable error and usage", async () => {
    saveConfig(config());
    const server = startServer(0);
    try {
      const response = await fetch(new URL("/v1/responses", server.url), {
        method: "POST", headers: { "content-type": "application/json" },
        body: body.replace("hello", "fixture refusal"),
      });
      expect(response.status).toBe(200);
      const terminal = (await response.text()).split("\n").filter(line => line.startsWith("data: {"))
        .map(line => JSON.parse(line.slice("data: ".length)))
        .filter(event => ["response.failed", "response.incomplete", "response.completed"].includes(event.type));
      expect(terminal).toEqual([expect.objectContaining({
        type: "response.failed",
        response: expect.objectContaining({
          status: "failed", retryable: false,
          error: expect.objectContaining({ code: "invalid_prompt" }),
          usage: expect.objectContaining({ input_tokens: 7, output_tokens: 2 }),
        }),
      })]);
      expect(recordedLaunches()).toEqual([["--version"], ["acp", "--sandbox"]]);
    } finally {
      await server.stop(true);
    }
  });

  test.each(["ordinary", "spawned", "ordinary after spawned handshake"])("a local WebSocket frame is classified by its turn metadata (%s)", async scenario => {
    const spawned = scenario === "spawned";
    const stale = scenario === "ordinary after spawned handshake";
    const spawnMetadata = JSON.stringify({ subagent_kind: "thread_spawn" });
    saveConfig({ ...config(), websockets: true } as OcxConfig);
    const server = startServer(0);
    try {
      const clientMetadata = spawned
        ? { "x-codex-turn-metadata": spawnMetadata }
        : stale ? { "x-codex-turn-metadata": JSON.stringify({ request_kind: "turn", thread_source: "user" }) } : undefined;
      const { text: received } = await responsesWebSocketTurn(server.url, {
        ...responsesBody, type: "response.create", client_metadata: clientMetadata,
      }, stale ? { "x-codex-turn-metadata": spawnMetadata } : {});
      if (spawned) {
        expect(received).toContain("agy_acp_interactive_only");
        expect(existsSync(argsFile)).toBe(false);
      } else {
        expect(received).toContain("fake acp answer for gemini-4-argon");
        expect(received).toContain("response.completed");
        expect(received).not.toContain("agy_acp_local_only");
      }
    } finally {
      await server.stop(true);
    }
  }, WEBSOCKET_TEST_TIMEOUT_MS);

  test("a subagent turn is refused with a 403 before the CLI starts", async () => {
    saveConfig(config());
    const server = startServer(0);
    try {
      const response = await fetch(new URL("/v1/responses", server.url), {
        method: "POST",
        headers: { "content-type": "application/json", "x-codex-parent-thread-id": "parent-thread" },
        body,
      });
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ error: { type: "permission_error", code: "agy_acp_interactive_only" } });
      expect(existsSync(argsFile)).toBe(false);
    } finally {
      await server.stop(true);
    }
  });

  for (const path of ["/v1/chat/completions", "/v1/responses/compact", "/v1/responses"]) {
    const cases: Array<[string, { headers?: Record<string, string>; metadata?: string }]> = [
      ["memgen header", { headers: { "x-openai-memgen-request": "true" } }],
      ["memory-consolidation subagent header", { headers: { "x-openai-subagent": "memory_consolidation" } }],
      ["memory metadata header", { headers: { [turnMetadata]: memoryMetadata } }],
      ["thread-spawn metadata header", { headers: { [turnMetadata]: spawnMetadata } }],
      ["automatic-compaction metadata header", { headers: { [turnMetadata]: compactionMetadata("auto") } }],
      ["memory metadata in the body", { metadata: memoryMetadata }],
      ["thread-spawn metadata in the body", { metadata: spawnMetadata }],
      ["automatic-compaction metadata in the body", { metadata: compactionMetadata("auto") }],
    ];
    test.each(cases)(`${path} refuses unattended turns before starting agy (%s)`, async (_name, { headers, metadata }) => {
      saveConfig(config());
      const server = startServer(0);
      try {
        const payload = path === "/v1/chat/completions"
          ? { model, messages: [{ role: "user", content: "hello" }] }
          : responsesBody;
        const response = await fetch(new URL(path, server.url), {
          method: "POST",
          headers: { "content-type": "application/json", ...headers },
          body: JSON.stringify({ ...payload, ...(metadata ? { client_metadata: { [turnMetadata]: metadata } } : {}) }),
        });
        const responseBody = await response.text();
        expect({ status: response.status, launches: recordedLaunches() }).toEqual({ status: 403, launches: [] });
        expect(JSON.parse(responseBody)).toMatchObject(interactiveOnlyError);
      } finally {
        await server.stop(true);
      }
    });
  }

  describe("native Chat bridges", () => {
    const geminiBody = { contents: [{ role: "user", parts: [{ text: "hello" }] }] };
    const geminiRefusal = { error: { code: 403, message: "request not permitted", status: "PERMISSION_DENIED" } };
    const ollamaRefusal = { error: "request not permitted" };
    const ingresses = [
      { path: `/v1beta/models/${model}:generateContent`, payload: geminiBody, refusal: geminiRefusal },
      { path: `/v1beta/models/${model}:streamGenerateContent?alt=sse`, payload: geminiBody, refusal: geminiRefusal },
      { path: "/v1beta/interactions", payload: { model, input: "hello", stream: true }, refusal: geminiRefusal },
      { path: "/v1/interactions", payload: { model, input: "hello", stream: true }, refusal: geminiRefusal },
      { path: "/api/chat", payload: { model, messages: [{ role: "user", content: "hello" }], stream: false }, refusal: ollamaRefusal },
      { path: "/api/generate", payload: { model, prompt: "hello", stream: true }, refusal: ollamaRefusal },
    ];
    const metadataCases: Array<[string, string]> = [
      ["memory", memoryMetadata],
      ["memory consolidation", JSON.stringify({ request_kind: "turn", thread_source: "memory_consolidation" })],
      ["thread spawn", spawnMetadata],
      ["automatic compaction", compactionMetadata("auto")],
    ];
    const headerCases: Array<[string, Record<string, string>]> = [
      ["memgen header", { "x-openai-memgen-request": "true" }],
      ["memory-consolidation subagent header", { "x-openai-subagent": "memory_consolidation" }],
      ["collab-spawn subagent header", { "x-openai-subagent": "collab_spawn" }],
      ["parent-thread header", { "x-codex-parent-thread-id": "parent-thread" }],
      ...metadataCases.map(([name, metadata]): [string, Record<string, string>] => [
        `${name} metadata header`, { [turnMetadata]: metadata },
      ]),
    ];

    for (const { path, payload, refusal } of ingresses) {
      const gemini = path.startsWith("/v1");
      const cases: Array<{ name: string; headers: Record<string, string>; body: unknown; status: number; refusal: unknown }> =
        headerCases.map(([name, headers]) => ({ name, headers, body: payload, status: 403, refusal }));
      // Gemini accepts extra top-level fields. Ollama rejects unknown request fields before routing.
      for (const [name, metadata] of metadataCases) {
        cases.push({
          name: `${name} body metadata`,
          headers: {},
          body: { ...payload, client_metadata: { [turnMetadata]: metadata } },
          status: gemini ? 403 : 400,
          refusal: gemini ? geminiRefusal : { error: "Unsupported request field" },
        });
      }
      const send = (base: URL, body: unknown, headers: Record<string, string> = {}) => fetch(new URL(path, base), {
        method: "POST",
        headers: { "content-type": "application/json", ...headers },
        body: JSON.stringify(body),
      });

      test.each(cases.map(item => [item.name, item] as const))(`${path} refuses %s before any agy invocation`, async (_name, item) => {
        saveConfig(config());
        const server = startServer(0);
        try {
          const response = await send(server.url, item.body, item.headers);
          const content = await response.text();
          expect({ status: response.status, launches: recordedLaunches() }).toEqual({ status: item.status, launches: [] });
          expect(JSON.parse(content)).toEqual(item.refusal);
        } finally {
          await server.stop(true);
        }
      });

      test(`${path} reaches agy for an interactive request`, async () => {
        saveConfig(config());
        const server = startServer(0);
        try {
          const response = await send(server.url, payload, {
            [turnMetadata]: JSON.stringify({ request_kind: "turn", thread_source: "user" }),
          });
          expect(response.status).toBe(200);
          expect(await response.text()).toContain("fake acp answer for gemini-4-argon");
          expect(recordedLaunches()).toEqual([["--version"], ["acp", "--sandbox"]]);
        } finally {
          await server.stop(true);
        }
      });
    }
  });

  describe("HTTP Chat session reuse", () => {
    const apiKey = "ocx_data_agyresumefixture";
    const keyed = (): OcxConfig => ({
      ...config(),
      apiKeys: [{ id: "agy-key", name: "agy", key: apiKey, createdAt: "2026-12-15T00:00:00.000Z" }],
    });
    const chatTurn = async (base: URL, messages: unknown[], headers: Record<string, string>) => {
      const response = await fetch(new URL("/v1/chat/completions", base), {
        method: "POST",
        headers: { "content-type": "application/json", ...headers },
        body: JSON.stringify({ model, stream: false, messages }),
      });
      expect(response.status).toBe(200);
      return (await response.json() as { choices: Array<{ message: { content: string } }> }).choices[0]!.message.content;
    };
    const twoTurns = async (headers: Record<string, string>, sameThread = true) => {
      const thread = crypto.randomUUID();
      headers = { ...headers, "thread-id": thread };
      const server = startServer(0);
      try {
        const first = [{ role: "system", content: "be brief" }, { role: "user", content: "hello" }];
        const answer = await chatTurn(server.url, first, headers);
        expect(answer).toContain("fake acp answer for gemini-4-argon");
        const next = await chatTurn(server.url, [...first, { role: "assistant", content: answer }, { role: "user", content: "again" }],
          sameThread ? headers : { ...headers, "thread-id": crypto.randomUUID() });
        expect(next).toContain("fake acp answer for gemini-4-argon");
      } finally {
        await server.stop(true);
      }
      expect(recordedLaunches().filter(args => args[0] === "acp")).toHaveLength(2);
      return readFileSync(methodsFile, "utf8").trim().split("\n").filter(method => /session\/(new|resume|load)$/.test(method));
    };

    test("an API-keyed loopback caller resumes the same durable session across agy processes", async () => {
      saveConfig(keyed());
      expect(await twoTurns({ "x-opencodex-api-key": apiKey })).toEqual(["session/new", "session/resume"]);
    });

    test("verified keyless loopback resumes only on the same thread", async () => {
      saveConfig(keyed());
      expect(await twoTurns({})).toEqual(["session/new", "session/resume"]);
    });

    test("a keyless loopback caller on another thread gets a fresh agy session", async () => {
      saveConfig(keyed());
      expect(await twoTurns({}, false)).toEqual(["session/new", "session/new"]);
    });
  });

  test("Responses WebSocket refuses frame-local automatic compaction before starting agy", async () => {
    saveConfig({ ...config(), websockets: true } as OcxConfig);
    const server = startServer(0);
    try {
      const { terminal } = await responsesWebSocketTurn(server.url, {
        ...responsesBody,
        type: "response.create",
        input: [...responsesBody.input, { type: "compaction_trigger" }],
        client_metadata: { [turnMetadata]: compactionMetadata("auto") },
      });
      expect(terminal).toMatchObject({ type: "error", status: 403, ...interactiveOnlyError });
      expect(recordedLaunches()).toEqual([]);
    } finally {
      await server.stop(true);
    }
  }, WEBSOCKET_TEST_TIMEOUT_MS);

  test("an unattended ACP Compact refusal never opens its reasoning archive", async () => {
    saveConfig({ ...config(), reasoningRetention: { enabled: true, maxTokens: 1 } });
    const archive = join(testDir, "home", "reasoning-archive");
    writeFileSync(archive, "fixture blocks archive creation");
    const server = startServer(0);
    try {
      const response = await fetch(new URL("/v1/responses/compact", server.url), {
        method: "POST",
        headers: { "content-type": "application/json", [turnMetadata]: compactionMetadata("auto") },
        body: JSON.stringify({ ...responsesBody, input: [
          { type: "reasoning", summary: [{ type: "summary_text", text: "fixture history ".repeat(100) }] },
          ...responsesBody.input,
        ] }),
      });
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject(interactiveOnlyError);
      expect(readFileSync(archive, "utf8")).toBe("fixture blocks archive creation");
      expect(recordedLaunches()).toEqual([]);
    } finally {
      await server.stop(true);
    }
  });

  test("Chat preserves the ACP locality refusal code for a relayed request", async () => {
    saveConfig(config());
    const server = startServer(0);
    try {
      const response = await fetch(new URL("/v1/chat/completions", server.url), {
        method: "POST", headers: { "content-type": "application/json", "x-forwarded-for": "203.0.113.9" },
        body: JSON.stringify({ model, messages: [{ role: "user", content: "hello" }] }),
      });
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ error: { type: "permission_error", code: "agy_acp_local_only" } });
      expect(recordedLaunches()).toEqual([]);
    } finally {
      await server.stop(true);
    }
  });

  test("manual compaction does not open another ACP session or alter the existing chat", async () => {
    saveConfig(config());
    const server = startServer(0);
    try {
      const headers = { "content-type": "application/json", "session_id": crypto.randomUUID() };
      const first = await fetch(new URL("/v1/responses", server.url), { method: "POST", headers: { ...headers, "x-opencodex-agy-new-session": "true" }, body });
      expect(await first.text()).toContain("response.completed");
      const response = await fetch(new URL("/v1/responses/compact", server.url), {
        method: "POST",
        headers: { ...headers, [turnMetadata]: compactionMetadata("manual") },
        body,
      });
      expect(response.ok).toBe(false);
      expect(await response.text()).toContain("agy_acp_compaction_unsupported");
      expect(recordedLaunches()).toEqual([["--version"], ["acp", "--sandbox"]]);
      const next = await fetch(new URL("/v1/responses", server.url), { method: "POST", headers, body: JSON.stringify({
        ...responsesBody,
        input: [...responsesBody.input, { role: "assistant", content: [{ type: "output_text", text: "fake acp answer for gemini-4-argon" }] }, { role: "user", content: "continue" }],
      }) });
      expect(await next.text()).toContain("response.completed");
    } finally {
      await server.stop(true);
    }
  });

  test("a request through a declared loopback reverse proxy is not local: HTTP and WebSocket are refused before the CLI starts", async () => {
    // The operator declares that loopback connections on the public listener come from a proxy, so the
    // listener path classifies this real request as remote end to end.
    saveConfig({ ...config(), websockets: true, dashboardTrustedProxy: { origin: "https://dash.example.test", proxyAddresses: ["127.0.0.1"] } } as OcxConfig);
    const server = startServer(0);
    try {
      const response = await fetch(new URL("/v1/responses", server.url), { method: "POST", headers: { "content-type": "application/json" }, body });
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ error: { type: "permission_error", code: "agy_acp_local_only" } });

      const { text: received } = await responsesWebSocketTurn(server.url, {
        ...responsesBody, type: "response.create",
      });
      expect(received).toContain("agy_acp_local_only");
      expect(received).not.toContain("fake acp answer");
      expect(existsSync(argsFile)).toBe(false);
    } finally {
      await server.stop(true);
    }
  }, WEBSOCKET_TEST_TIMEOUT_MS);

  test("a same-machine reverse proxy's forwarding headers make a loopback request remote: HTTP and WebSocket", async () => {
    saveConfig({ ...config(), websockets: true } as OcxConfig);
    const server = startServer(0);
    try {
      for (const header of [{ "X-Forwarded-For": "203.0.113.9" }, { "Tailscale-User-Login": "someone@example.test" }]) {
        const response = await fetch(new URL("/v1/responses", server.url), { method: "POST", headers: { "content-type": "application/json", ...header }, body });
        expect(response.status).toBe(403);
        expect(await response.json()).toMatchObject({ error: { code: "agy_acp_local_only" } });
      }
      const { text: received } = await responsesWebSocketTurn(server.url, {
        ...responsesBody, type: "response.create",
      }, { "CF-Connecting-IP": "203.0.113.9" });
      expect(received).toContain("agy_acp_local_only");
      expect(existsSync(argsFile)).toBe(false);
    } finally {
      await server.stop(true);
    }
  }, WEBSOCKET_TEST_TIMEOUT_MS);

  test("an explicit connection test opens ACP, but catalog refresh uses configured models", async () => {
    const { managementFetch } = await import("../helpers/management-auth");
    const { clearModelCache } = await import("../../src/codex/model-cache");
    const base = config();
    base.providers["antigravity-acp"]!.liveModels = true;
    base.providers["antigravity-acp"]!.models = ["gemini-stale"];
    saveConfig(base);
    clearModelCache("antigravity-acp");
    const server = startServer(0);
    try {
      const probe = await managementFetch(new URL("/api/providers/test?name=antigravity-acp", server.url), { method: "POST" });
      expect(probe.status).toBe(200);
      expect(await probe.json()).toMatchObject({ ok: true, models: 2, message: "Connected. 2 models." });

      const refresh = await managementFetch(new URL("/api/model-discovery/refresh", server.url), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ provider: "antigravity-acp" }),
      });
      expect(refresh.status).toBe(200);
      expect(await refresh.json()).toMatchObject({ ok: false, applicable: false, provider: "antigravity-acp", reason: "static_catalog" });

      const modelsRes = await managementFetch(new URL("/api/models", server.url));
      expect(modelsRes.status).toBe(200);
      const rows = await modelsRes.json() as Array<{ id: string; provider?: string }>;
      expect(rows.filter(m => m.provider === "antigravity-acp").map(m => m.id)).toContain("gemini-stale");

      writeFileSync(join(testDir, "version.json"), JSON.stringify({ stdout: "SECRET_STDERR_LEAK\n", stderr: "SECRET_STDERR_LEAK\n", exitCode: 1 }));
      writeFileSync(process.env.OPENCODEX_AGY_BIN!, readFileSync(process.env.OPENCODEX_AGY_BIN!, "utf8") + "\n");
      const bad = await (await managementFetch(new URL("/api/providers/test?name=antigravity-acp", server.url), { method: "POST" })).json() as { ok: boolean; error?: string };
      expect(bad).toMatchObject({ ok: false, error: "Antigravity CLI version check failed." });
      expect(JSON.stringify(bad)).not.toContain("SECRET_STDERR_LEAK");
    } finally {
      clearModelCache("antigravity-acp");
      await server.stop(true);
    }
  });

  test("the explicit provider test passes provider proxy and CA but not host credentials", async () => {
    const { managementFetch } = await import("../helpers/management-auth");
    const { clearModelCache } = await import("../../src/codex/model-cache");
    const previous = { SSL_CERT_FILE: process.env.SSL_CERT_FILE, OPENAI_API_KEY: process.env.OPENAI_API_KEY };
    process.env.SSL_CERT_FILE = "/fixture/test-ca.pem";
    process.env.OPENAI_API_KEY = "fixture-not-forwarded";
    const wrapper = process.env.OPENCODEX_AGY_BIN!;
    const script = readFileSync(wrapper, "utf8");
    writeFileSync(wrapper, script.replace("#!/bin/sh\n", `#!/bin/sh
if [ "$1" = acp ]; then
  [ "$HTTPS_PROXY" = "http://proxy.example.test:8080/" ] || exit 31
  [ "$SSL_CERT_FILE" = "/fixture/test-ca.pem" ] || exit 32
  [ -z "$OPENAI_API_KEY" ] || exit 33
fi
`));
    const base = config();
    base.providers["antigravity-acp"]!.liveModels = true;
    base.providers["antigravity-acp"]!.proxy = "http://proxy.example.test:8080";
    saveConfig(base);
    clearModelCache("antigravity-acp");
    const server = startServer(0);
    try {
      const probe = await managementFetch(new URL("/api/providers/test?name=antigravity-acp", server.url), { method: "POST" });
      expect(await probe.json()).toMatchObject({ ok: true, models: 2 });
      const refresh = await managementFetch(new URL("/api/model-discovery/refresh", server.url), {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ provider: "antigravity-acp" }),
      });
      expect(await refresh.json()).toMatchObject({ ok: false, applicable: false, reason: "static_catalog" });
    } finally {
      await server.stop(true);
      clearModelCache("antigravity-acp");
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key]; else process.env[key] = value;
      }
    }
  });
});
