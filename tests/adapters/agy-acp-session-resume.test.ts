import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openAgySessionStore } from "../../src/adapters/agy-acp/continuation";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { errorCode, parsed, run, script, terminal } from "../fixtures/agy-acp/harness";

test("cold continuation reserves a bound cursor once across overlapping requests", async () => {
  const home = mkdtempSync(join(tmpdir(), "ocx-agy-resume-"));
  const request = parsed({ _agyAcpThreadId: crypto.randomUUID() });
  const deps = { openSessionStore: () => openAgySessionStore(home) };
  const options = { parsed: request, deps };
  try {
    expect(terminal(await run(script(undefined, { resume: true }), options))).toMatchObject([{ type: "done" }]);
    request.context.messages.push({ role: "assistant", content: [{ type: "text", text: "hello" }], timestamp: 1 },
      { role: "user", content: "follow-up", timestamp: 2 });
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const first = run(script((frame, api, state) => {
      if (frame.method !== "session/resume") return;
      started.resolve();
      void release.promise.then(() => api.reply(frame.id, { sessionId: frame.params.sessionId, configOptions: state.config }));
      return true;
    }, { resume: true }), { ...options, deps: { ...deps, turnTimeoutMs: 2_000 } });
    try {
      await Promise.race([started.promise, first]);
      const duplicate = await run(script(undefined, { resume: true }), options);
      expect(errorCode(duplicate)).toBe("agy_acp_session_conflict");
      expect(duplicate.sent).toEqual([]);
    } finally { release.resolve(); await first; }
    const completed = await first;
    expect(terminal(completed)).toMatchObject([{ type: "done" }]);
    expect(completed.sent.map(frame => frame.method)).toEqual(["initialize", "session/resume", "session/prompt"]);
    expect(completed.sent.at(-1)?.params.prompt.at(-1)?.text).toContain("follow-up");
    expect(completed.sent.at(-1)?.params.prompt.at(-1)?.text).not.toContain("hi there");
  } finally { await removeTreeWithRetry(home); }
});
