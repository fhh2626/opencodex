/**
 * A fake `agy` for tests: `--version` prints 1.5.3; `acp` serves a minimal ACP v1 session over stdio.
 * It records the argv it was started with into AGY_FAKE_ARGS_FILE when that is set.
 */
import { appendFileSync, existsSync, readFileSync } from "node:fs";

const args = process.argv.slice(2);
if (process.env.AGY_FAKE_ARGS_FILE) appendFileSync(process.env.AGY_FAKE_ARGS_FILE, JSON.stringify({ args, cwd: process.cwd() }) + "\n");
if (args[0] === "--version") {
  const file = process.env.AGY_FAKE_VERSION_FILE;
  const version = file && existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : { stdout: "1.5.3\n", exitCode: 0 };
  if (version.stderr) process.stderr.write(version.stderr);
  process.stdout.write(version.stdout);
  process.exit(version.exitCode);
}
if (args[0] !== "acp") process.exit(2);

let config = [{ id: "model", name: "Model", category: "model", type: "select", currentValue: "gemini-3.8-flash", options: [
  { value: "gemini-3.8-flash", name: "Gemini 3.8 Flash" }, { value: "gemini-4-argon", name: "Gemini 4 Argon" },
] }, { id: "thought_level", name: "Thinking", category: "thought_level", type: "select", currentValue: "extra", options: [
  { value: "low", name: "Low" }, { value: "extra", name: "Extra" },
] }];
const write = (frame: unknown) => process.stdout.write(JSON.stringify(frame) + "\n");
const imageCapabilityFile = process.env.AGY_FAKE_IMAGE_CAPABILITY_FILE;
const acceptsImages = !!imageCapabilityFile && existsSync(imageCapabilityFile);
const missingSessionFile = process.env.AGY_FAKE_MISSING_SESSION_FILE;
const missingSession = !!missingSessionFile && existsSync(missingSessionFile);
let buffer = "";
let archived = 0;
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
  buffer += chunk;
  let index: number;
  while ((index = buffer.indexOf("\n")) >= 0) {
    const frame = JSON.parse(buffer.slice(0, index));
    buffer = buffer.slice(index + 1);
    if (process.env.AGY_FAKE_METHODS_FILE) appendFileSync(process.env.AGY_FAKE_METHODS_FILE, `${frame.method}\n`);
    if (frame.method === "initialize") {
      const reply = () => write({ jsonrpc: "2.0", id: frame.id, result: { protocolVersion: 1, agentCapabilities: {
        sessionCapabilities: { resume: {} }, ...(missingSession ? { loadSession: true } : {}),
        ...(acceptsImages ? { promptCapabilities: { image: true } } : {}),
      } } });
      const gate = process.env.AGY_FAKE_INIT_GATE;
      if (gate && existsSync(gate)) {
        const wait = setInterval(() => {
          if (existsSync(gate)) return;
          clearInterval(wait);
          reply();
        }, 10);
      } else reply();
    }
    else if (frame.method === "session/new") write({ jsonrpc: "2.0", id: frame.id, result: { sessionId: `fake-${crypto.randomUUID()}`, configOptions: config } });
    else if (frame.method === "session/resume") {
      if (!frame.params.sessionId.startsWith("fake-")) throw new Error("unexpected fixture session ID");
      const id: string = frame.params.sessionId;
      write({ jsonrpc: "2.0", id: frame.id, ...(missingSession
        ? { error: { code: -32603, message: `Failed to read session ${id}; retry, or load it with session/load` } }
        : { result: { sessionId: id, configOptions: config } }) });
    }
    else if (frame.method === "session/load" && missingSession) {
      write({ jsonrpc: "2.0", id: frame.id, error: { code: -32002, message: `Session not found: ${frame.params.sessionId}` } });
    }
    else if (frame.method === "session/set_config_option") {
      config = config.map(option => option.id === frame.params.configId ? { ...option, currentValue: frame.params.value } : option);
      // The second model has no user-selectable thinking level.
      if (frame.params.value === "gemini-4-argon") config = config.filter(option => option.id !== "thought_level");
      write({ jsonrpc: "2.0", id: frame.id, result: { configOptions: config } });
    } else if (frame.method === "session/prompt") {
      const update = (sessionUpdate: string, text: string) =>
        write({ jsonrpc: "2.0", method: "session/update", params: { sessionId: frame.params.sessionId, update: { sessionUpdate, content: { type: "text", text } } } });
      const prompt: string = frame.params.prompt.filter((block: { type: string }) => block.type === "text")
        .map((block: { text: string }) => block.text).join("\n");
      const images = frame.params.prompt.filter((block: { type: string }) => block.type === "image");
      if ((prompt.includes("fixture expect native image") && (!acceptsImages || images.length !== 1
        || images[0].mimeType !== "image/png" || images[0].data !== "AQ=="))
        || (prompt.includes("fixture expect new text only") && images.length > 0)
        || (prompt.includes("fixture expect projected image") && (images.length !== 0 || !prompt.includes("fixture projected image")))) {
        write({ jsonrpc: "2.0", id: frame.id, error: { code: -32602, message: "unexpected fixture image blocks" } });
        continue;
      }
      if (prompt.startsWith("OpenCodex is transferring archived conversation data")) {
        archived++;
        if (prompt.includes("fixture ACP exits during history")) process.exit(27);
        if (prompt.includes("fixture bad history acknowledgement")) update("agent_message_chunk", "do not relay this history reply");
        else update("agent_message_chunk", "OCX_HISTORY_RECEIVED");
        write({ jsonrpc: "2.0", method: "session/update", params: { sessionId: frame.params.sessionId,
          update: { sessionUpdate: "usage_update", used: 10_000 * archived,
            size: prompt.includes("fixture low remaining context") ? 20_000 : 1_048_576 } } });
        write({ jsonrpc: "2.0", id: frame.id, result: { stopReason: "end_turn", usage: { inputTokens: 1000, outputTokens: 25 } } });
        continue;
      }
      const summary = prompt.match(/fixture summary source ([12])/);
      if (summary && prompt.includes("You are a context summarization assistant.")) {
        update("agent_message_chunk", `fixture summary ${summary[1]} for ${config[0]!.currentValue}`);
        write({ jsonrpc: "2.0", id: frame.id, result: { stopReason: "end_turn" } });
        continue;
      }
      if (prompt.includes("fixture uncertain prompt")) process.exit(27);
      if (prompt.includes("fixture refusal")) {
        write({ jsonrpc: "2.0", id: frame.id, result: { stopReason: "refusal", usage: { inputTokens: 7, outputTokens: 2 } } });
        continue;
      }
      if (prompt.includes("fixture reasoning first")) {
        update("agent_thought_chunk", "o");
        update("agent_message_chunk", "short answer.");
      } else {
        update("agent_message_chunk", `fake acp answer for ${config[0]!.currentValue}`);
      }
      const usage = prompt.includes("fixture auto threshold") && !prompt.includes("You are a context summarization assistant.")
        ? { inputTokens: 115_000, outputTokens: 25 } : { inputTokens: 1000, outputTokens: 25 };
      write({ jsonrpc: "2.0", id: frame.id, result: { stopReason: "end_turn", usage } });
    }
  }
});
process.stdin.on("end", () => process.exit(0));
