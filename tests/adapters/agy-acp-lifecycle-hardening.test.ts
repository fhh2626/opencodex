import { describe, expect, spyOn, test } from "bun:test";
import * as profiles from "../../src/adapters/agy-acp/profiles";
import { openAgySessionStore } from "../../src/adapters/agy-acp/continuation";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { classifyFrame } from "../../src/adapters/agy-acp/acp";
import { errorCode, parsed, run, script, terminal } from "../fixtures/agy-acp/harness";

describe("headless authentication", () => {
  test("sanitizes error frames and recognizes only the bounded auth prefix", () => {
    const classify = (code: number, message: string) => classifyFrame({ id: 1, error: { code, message, secret: "private" } });
    expect(classify(-32603, "No browser is available here: private")).toEqual({ kind: "response", id: 1, error: { code: -32603, signInRequired: true } });
    expect(classify(-32603, "other No browser is available here")).toEqual({ kind: "response", id: 1, error: { code: -32603 } });
    expect(classify(-32602, "No browser is available here")).toEqual({ kind: "response", id: 1, error: { code: -32602 } });
  });
  for (const phase of ["initialize", "session/new", "session/set_config_option", "session/prompt"]) {
    test(`maps headless authentication during ${phase}`, async () => {
      const h = await run(script((frame, api) => {
        if (frame.method !== phase) return;
        api.error(frame.id, -32603, "No browser is available here: private");
        return true;
      }), { ...(phase === "session/set_config_option" ? { parsed: parsed({}, "low") } : {}) });
      expect(errorCode(h)).toBe("agy_login_required");
      expect(JSON.stringify(terminal(h))).not.toContain("private");
    });
  }
  test("plain internal error remains a protocol error", async () => {
    const h = await run(script((frame, api) => { if (frame.method === "initialize") { api.error(frame.id, -32603, "private"); return true; } }));
    expect(errorCode(h)).toBe("agy_acp_protocol");
  });
});

test("a CLI replaced while preparing outbound images cannot use the old version verdict", async () => {
  const root = mkdtempSync(join(tmpdir(), "ocx-agy-update-"));
  try {
    const binary = join(root, "fake-agy");
    writeFileSync(binary, "original");
    const request = parsed();
    let replaced = false;
    request.context.messages = [{ role: "user", timestamp: 0, content: [{ type: "image",
      get imageUrl() {
        // Run between fitAcpImages reading the attachment and the awaiting driver resuming.
        if (!replaced) queueMicrotask(() => { writeFileSync(binary, "new version"); replaced = true; });
        return "data:image/png;base64,AQ==";
      },
    }] }];
    const result = await run(script(undefined, { image: true }), { parsed: request, deps: { resolveBinary: () => binary } });
    expect(replaced).toBe(true);
    expect(result.probed).toBe(1);
    expect(result.spawned).toBe(0);
    expect(errorCode(result)).toBe("agy_acp_unavailable");
    expect(result.removed).toBe(true);
  } finally { await removeTreeWithRetry(root); }
});

test("a profile change during image preparation blocks resume and releases the original lease", async () => {
  const root = mkdtempSync(join(tmpdir(), "ocx-agy-profile-"));
  let authority = "fixture-original";
  const selection = spyOn(profiles, "agyCatalogSelection").mockImplementation(() => ({ name: "default", authority }));
  try {
    const request = parsed({ _agyAcpThreadId: crypto.randomUUID() });
    const opts = { parsed: request, deps: { openSessionStore: () => openAgySessionStore(root) } };
    const agent = script(undefined, { image: true, resume: true });
    expect(terminal(await run(agent, opts))).toMatchObject([{ type: "done" }]);
    let change = true;
    request.context.messages.push({ role: "assistant", content: [{ type: "text", text: "hello" }], timestamp: 1 },
      { role: "user", timestamp: 2, content: [{ type: "image", get imageUrl() {
        if (change) queueMicrotask(() => { authority = "fixture-replaced"; });
        return "data:image/png;base64,AQ==";
      } }] });
    const rejected = await run(agent, opts);
    expect(authority).toBe("fixture-replaced");
    expect(rejected.spawned).toBe(0);
    expect(errorCode(rejected)).toBe("agy_acp_session_conflict");
    expect(rejected.removed).toBe(true);
    change = false;
    authority = "fixture-original";
    const resumed = await run(agent, opts);
    expect(resumed.sent.find(frame => frame.method === "session/resume")?.params.sessionId).toBe("s1");
    expect(terminal(resumed)).toMatchObject([{ type: "done" }]);
  } finally { selection.mockRestore(); await removeTreeWithRetry(root); }
});

test("harness failure interrupts the turn without exposing stderr", async () => {
  let reaped = 0;
  const h = await run(script((frame, api) => {
    if (frame.method !== "session/prompt") return;
    api.stderr("E1234 12:34:56.789 42 server.py:12] Agent connection lost for session private\n");
    return true;
  }), { deps: { reap: async () => { reaped++; } } });
  expect(errorCode(h)).toBe("agy_acp_harness_failed");
  expect(JSON.stringify(terminal(h))).not.toContain("private");
  expect(reaped).toBe(1);
});

test("shutdown fallback kills only tracked process groups and forgets reaped children", async () => {
  const { createAgyProcessRegistry } = await import("../../src/adapters/agy-acp/shutdown");
  const killed: number[] = [];
  const registry = createAgyProcessRegistry(pid => killed.push(pid));
  const first = registry.track(101);
  registry.track(202);
  first();
  registry.killAll();
  expect(killed).toEqual([202]);
});
