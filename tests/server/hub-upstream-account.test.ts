import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { forwardLinkRequestHeaders } from "../../src/client/link-relay";
import { readCodexAccountRecord, saveCodexAccountCredential } from "../../src/codex/account-store";
import { codexUpstreamAccountKey } from "../../src/codex/auth-api/account-identity";
import type { CodexAuthContext } from "../../src/codex/auth-context";
import { clearAccountQuota } from "../../src/codex/quota";
import { clearAccountNeedsReauth, markAccountNeedsReauth } from "../../src/codex/account-runtime-state";
import { clearCodexUpstreamHealth, clearThreadAccountMap } from "../../src/codex/routing";
import { clearPoolRotationState } from "../../src/codex/pool-rotation";
import { linkRouteAllowed, UPSTREAM_ACCOUNT_PATH } from "../../src/link/routes";
import { resolveDataPlaneAdmissionSecret, type DataPlaneAdmission } from "../../src/server/auth-cors";
import {
  currentUpstreamAccountSample, handleHubUpstreamAccount, noteDeliveredCodexQuota, openExternalResponsesTurn, resetUpstreamAccountSamplesForTests,
  settleExternalResponsesTurn, settleRelayedCodexQuota,
} from "../../src/server/hub-upstream-account";
import { handleResponses } from "../../src/server/responses";
import { startServer } from "../../src/server";
import { saveConfig } from "../../src/config";
import { acquireOwnedSpendHome } from "../helpers/owned-spend-home";
import { codexWsQuotaObserver } from "../../src/server/responses/core-codex-account";
import { sendMappedTurnError } from "../../src/server/index/websocket-handler";
import { sendJsonFrame, sendResponseToWebSocket, WsSendDroppedError } from "../../src/server/ws-bridge";
import * as delivery from "../../src/server/responses/passthrough-delivery";
import type { OcxConfig, OcxProviderConfig } from "../../src/types";
import { removeTreeWithRetry } from "../helpers/remove-tree";

/**
 * #9414: a linked child reads the upstream account key behind the Codex quota its home last relayed to it.
 * The pair is scoped to the caller's configured key generation, replaced atomically per relayed sample,
 * and returned only while its reset times are current.
 */
const ADMIN = "ocx_admin_" + "a".repeat(43);
const KEY_A = "ocx_data_" + "a".repeat(32);
const KEY_B = "ocx_data_" + "b".repeat(32);
const provider: OcxProviderConfig = { adapter: "openai-responses", authMode: "forward", baseUrl: "https://chatgpt.com/backend-api/codex" };
const previous = { home: process.env.OPENCODEX_HOME, admin: process.env.OPENCODEX_ADMIN_AUTH_TOKEN };
let home = "";
let config: OcxConfig;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "ocx-upstream-account-"));
  process.env.OPENCODEX_HOME = home;
  process.env.OPENCODEX_ADMIN_AUTH_TOKEN = ADMIN;
  resetUpstreamAccountSamplesForTests();
  clearAccountQuota();
  config = { runtimeRole: "hub", providers: { openai: provider }, codexAccounts: [], apiKeys: [
    { id: "link-a", name: "Link A", key: KEY_A, createdAt: "2026-01-01T00:00:00.000Z" },
    { id: "link-b", name: "Link B", key: KEY_B, createdAt: "2026-01-01T00:00:00.000Z" },
  ] } as OcxConfig;
});

afterEach(() => {
  resetUpstreamAccountSamplesForTests();
  clearAccountQuota();
  for (const [name, value] of [["OPENCODEX_HOME", previous.home], ["OPENCODEX_ADMIN_AUTH_TOKEN", previous.admin]] as const) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  removeTreeWithRetry(home);
});

/** Synthetic bearer naming one workspace and member, as a pool credential carries. */
function workspaceToken(account: string, plan: string, user = "same-user"): string {
  return "header." + Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 3600,
    "https://api.openai.com/auth": { chatgpt_account_id: account, chatgpt_user_id: user, chatgpt_plan_type: plan },
  })).toString("base64url") + ".fake";
}
const future = (offset: number) => String(Math.floor(Date.now() / 1000) + offset);
function admit(secret: string): DataPlaneAdmission {
  const admission = resolveDataPlaneAdmissionSecret(secret, config, "dedicated");
  expect(admission?.kind).toBe("configured");
  return admission!;
}
function serving(workspace: string, user = "same-user") {
  return { kind: "pool", chatgptAccountId: workspace, accessToken: workspaceToken(workspace, "plus", user) };
}
function quota(primary = future(3600), secondary = future(86_400)): Headers {
  return new Headers({ "x-codex-primary-used-percent": "12", "x-codex-primary-reset-at": primary, "x-codex-secondary-reset-at": secondary });
}
async function read(secret: string, init: { path?: string; headers?: Record<string, string> } = {}): Promise<Response> {
  return handleHubUpstreamAccount(new Request(`http://127.0.0.1:10100${init.path ?? UPSTREAM_ACCOUNT_PATH}`, {
    headers: init.headers ?? { "x-opencodex-api-key": secret },
  }), config, config);
}
/** One delivered response: success unless a status is given. */
function recordRelayedCodexQuota(admission: DataPlaneAdmission, serving: { kind: string; chatgptAccountId?: string; accessToken?: string }, headers: Headers, now?: number, status = 200): void {
  settleRelayedCodexQuota(admission, serving, new Response(null, { status, headers }), now);
}
const keyOf = (workspace: string, user = "same-user") => codexUpstreamAccountKey(ADMIN, workspace, user);

describe("upstream account pair", () => {
  test("names the serving account and the reset times of the same relayed sample, and nothing else", async () => {
    const primary = future(3600), secondary = future(86_400);
    recordRelayedCodexQuota(admit(KEY_A), serving("work-a"), quota(primary, secondary), 1_000);
    const response = await read(KEY_A);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual({ upstreamAccountKey: keyOf("work-a"), observedAt: 1_000,
      resetAt: { primary: Number(primary), secondary: Number(secondary) } });
  });

  test("concurrent accounts on one link: the latest relayed sample replaces the whole pair", async () => {
    const a = quota(future(1000), future(9000)), b = quota(future(2000), future(8000));
    recordRelayedCodexQuota(admit(KEY_A), serving("work-a"), a);
    recordRelayedCodexQuota(admit(KEY_A), serving("work-b"), b);
    const body = await (await read(KEY_A)).json();
    expect(body.upstreamAccountKey).toBe(keyOf("work-b"));
    expect(body.resetAt).toEqual({ primary: Number(b.get("x-codex-primary-reset-at")), secondary: Number(b.get("x-codex-secondary-reset-at")) });
    recordRelayedCodexQuota(admit(KEY_A), serving("work-a"), a);
    expect((await (await read(KEY_A)).json()).upstreamAccountKey).toBe(keyOf("work-a"));
  });

  test("two links each read only their own pair", async () => {
    recordRelayedCodexQuota(admit(KEY_A), serving("work-a"), quota());
    expect((await read(KEY_B)).status).toBe(404);
    recordRelayedCodexQuota(admit(KEY_B), serving("work-b"), quota());
    expect((await (await read(KEY_A)).json()).upstreamAccountKey).toBe(keyOf("work-a"));
    expect((await (await read(KEY_B)).json()).upstreamAccountKey).toBe(keyOf("work-b"));
  });

  test("a late response from an old key generation is never readable after re-enrollment or revoke", async () => {
    const old = admit(KEY_A);
    const rotated = "ocx_data_" + "c".repeat(32);
    config.apiKeys![0] = { ...config.apiKeys![0]!, key: rotated };
    recordRelayedCodexQuota(old, serving("work-a"), quota());
    expect((await read(rotated)).status).toBe(404);
    expect((await read(KEY_A)).status).toBe(401);
    recordRelayedCodexQuota(admit(rotated), serving("work-b"), quota());
    expect((await (await read(rotated)).json()).upstreamAccountKey).toBe(keyOf("work-b"));
    config.apiKeys = config.apiKeys!.filter(key => key.id !== "link-a");
    expect((await read(rotated)).status).toBe(401);
  });

  test("during a key rotation the outgoing and pending secrets are separate generations", async () => {
    const pending = "ocx_data_" + "p".repeat(32);
    config.apiKeys![0] = { ...config.apiKeys![0]!, pendingRotation: { key: pending, expiresAt: new Date(Date.now() + 600_000).toISOString() } } as never;
    expect(admit(pending).contextPrincipalId).not.toBe(admit(KEY_A).contextPrincipalId);
    recordRelayedCodexQuota(admit(KEY_A), serving("work-a"), quota());
    expect((await read(pending)).status).toBe(404);
    recordRelayedCodexQuota(admit(pending), serving("work-b"), quota());
    expect((await (await read(pending)).json()).upstreamAccountKey).toBe(keyOf("work-b"));
    expect((await (await read(KEY_A)).json()).upstreamAccountKey).toBe(keyOf("work-a"));
  });

  test("an unidentified serving account or a malformed reset withdraws the pair; a sample without resets leaves it", async () => {
    const link = admit(KEY_A);
    recordRelayedCodexQuota(link, serving("work-a"), quota());
    recordRelayedCodexQuota(link, serving("work-a"), new Headers({ "x-codex-primary-used-percent": "40" }));
    expect((await read(KEY_A)).status).toBe(200);
    recordRelayedCodexQuota(link, { kind: "main" }, quota());
    expect((await read(KEY_A)).status).toBe(404);
    recordRelayedCodexQuota(link, serving("work-a"), quota());
    // A bearer that names another workspace cannot identify the account it served.
    recordRelayedCodexQuota(link, { kind: "pool", chatgptAccountId: "work-a", accessToken: workspaceToken("work-z", "plus") }, quota());
    expect((await read(KEY_A)).status).toBe(404);
    recordRelayedCodexQuota(link, serving("work-a"), quota());
    recordRelayedCodexQuota(link, serving("work-a"), quota("soon"));
    expect((await read(KEY_A)).status).toBe(404);
  });

  test("a passed reset or a rotated admin token retires the pair", async () => {
    const link = admit(KEY_A);
    recordRelayedCodexQuota(link, serving("work-a"), quota(future(60), future(86_400)));
    expect(currentUpstreamAccountSample(link.contextPrincipalId!, Date.now() + 61_000)).toBeUndefined();
    expect((await read(KEY_A)).status).toBe(404);
    recordRelayedCodexQuota(link, serving("work-a"), quota());
    process.env.OPENCODEX_ADMIN_AUTH_TOKEN = "ocx_admin_" + "b".repeat(43);
    expect((await read(KEY_A)).status).toBe(404);
  });

  test("environment and loopback callers record nothing", () => {
    recordRelayedCodexQuota({ kind: "environment", source: "dedicated", contextPrincipalId: "environment:x" }, serving("work-a"), quota());
    recordRelayedCodexQuota({ kind: "loopback", source: "loopback" }, serving("work-a"), quota());
    expect(currentUpstreamAccountSample("environment:x")).toBeUndefined();
  });
});

describe("upstream account route", () => {
  test("admits only the dedicated configured key on a hub, takes no parameters and is relayed by the child", async () => {
    recordRelayedCodexQuota(admit(KEY_A), serving("work-a"), quota());
    expect((await read(KEY_A, { headers: { authorization: `Bearer ${KEY_A}` } })).status).toBe(401);
    expect((await read(KEY_A, { headers: { "x-api-key": KEY_A } })).status).toBe(401);
    expect((await read(KEY_A, { path: `${UPSTREAM_ACCOUNT_PATH}?accountId=work-a` })).status).toBe(400);
    config.runtimeRole = undefined;
    const notHub = await read(KEY_A);
    expect(notHub.status).toBe(404);
    expect((await notHub.json()).error.code).toBe("upstream_account_not_a_hub");
    const url = new URL(`http://127.0.0.1${UPSTREAM_ACCOUNT_PATH}`);
    expect(linkRouteAllowed(url, new Request(url))).toBe(true);
    expect(linkRouteAllowed(url, new Request(url, { method: "POST" }))).toBe(false);
    const forwarded = forwardLinkRequestHeaders(new Headers({ authorization: "Bearer caller-oauth" }), KEY_A, UPSTREAM_ACCOUNT_PATH);
    expect(forwarded.get("x-opencodex-api-key")).toBe(KEY_A);
    expect(forwarded.get("authorization")).toBeNull();
  });
});

describe("settled from the response the caller is given", () => {
  test("a delivered failure withdraws; a delivered success without resets keeps the earlier delivered pair", async () => {
    const link = admit(KEY_A);
    recordRelayedCodexQuota(link, serving("work-a"), quota());
    recordRelayedCodexQuota(link, serving("work-b"), new Headers({ "x-codex-primary-used-percent": "5" }));
    expect((await (await read(KEY_A)).json()).upstreamAccountKey).toBe(keyOf("work-a"));
    recordRelayedCodexQuota(link, serving("work-b"), quota(), undefined, 502);
    expect((await read(KEY_A)).status).toBe(404);
  });

  test("a WebSocket rate-limit frame on an attempt publishes nothing by itself", () => {
    const accessToken = workspaceToken("work-ws", "plus");
    saveCodexAccountCredential("pool-ws", { accessToken, refreshToken: "fixture-refresh", chatgptAccountId: "work-ws", expiresAt: Date.now() + 3_600_000 });
    const ctx = { kind: "pool", accountId: "pool-ws", accessToken, chatgptAccountId: "work-ws",
      generation: readCodexAccountRecord("pool-ws")!.generation, writerGeneration: 0 } as unknown as CodexAuthContext;
    codexWsQuotaObserver(ctx, provider, "gpt-5.5")!(quota());
    expect(currentUpstreamAccountSample(admit(KEY_A).contextPrincipalId!)).toBeUndefined();
  });

  describe("through the Responses pipeline", () => {
    const POOL = "fixture-upstream-pool";
    let releaseSpend: (() => void) | undefined;
    const originalFetch = globalThis.fetch;
    beforeEach(() => {
      releaseSpend = acquireOwnedSpendHome();
      clearCodexUpstreamHealth(); clearThreadAccountMap(); clearPoolRotationState();
      saveCodexAccountCredential(POOL, { accessToken: workspaceToken("work-pool", "plus"), refreshToken: "fixture-refresh",
        chatgptAccountId: "work-pool", expiresAt: Date.now() + 3_600_000 });
    });
    afterEach(() => {
      globalThis.fetch = originalFetch; releaseSpend?.(); releaseSpend = undefined;
      clearCodexUpstreamHealth(); clearThreadAccountMap(); clearPoolRotationState();
    });
    const poolConfig = (): OcxConfig => ({ ...config, defaultProvider: "openai", activeCodexAccountId: POOL, autoSwitchThreshold: 0,
      codexMainAccountHardLock: false,
      codexAccounts: [{ id: POOL, isMain: false, email: "fixture@example.test", chatgptAccountId: "work-pool" }],
      providers: { openai: { ...provider, codexAccountMode: "pool", upstreamWebsocket: false, retryOnReset: {} } } } as OcxConfig);
    // The external route wraps each Responses turn exactly this way.
    const turn = (admission: DataPlaneAdmission) => settleExternalResponsesTurn(admission, () => handleResponses(new Request("http://localhost/v1/responses", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "gpt-5.5", stream: true, store: false, input: "fixture turn" }),
    }), poolConfig(), { model: "", provider: "" }, { admission }));
    const completed = (headers: Headers) => {
      headers.set("content-type", "text/event-stream");
      return new Response(`event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: { id: "resp_fixture", status: "completed", output: [] } })}\n\n`, { headers });
    };

    test("a delivered pool success publishes its account; a delivered 429 withdraws it", async () => {
      globalThis.fetch = (async () => completed(quota())) as typeof fetch;
      const ok = await turn(admit(KEY_A));
      expect(ok.status).toBe(200);
      await ok.text();
      expect((await (await read(KEY_A)).json()).upstreamAccountKey).toBe(keyOf("work-pool"));
      globalThis.fetch = (async () => Response.json({ error: { type: "rate_limit_error", message: "fixture" } },
        { status: 429, headers: { "x-should-retry": "false", "retry-after": "120" } })) as typeof fetch;
      const refused = await turn(admit(KEY_A));
      expect(refused.status).toBe(429);
      await refused.text();
      expect((await read(KEY_A)).status).toBe(404);
    });

    test("a 200 attempt replaced before output by a refusal withdraws instead of publishing its reset times", async () => {
      globalThis.fetch = (async () => completed(quota())) as typeof fetch;
      await (await turn(admit(KEY_A))).text();
      expect((await read(KEY_A)).status).toBe(200);
      clearCodexUpstreamHealth(); clearThreadAccountMap(); clearPoolRotationState();
      let sends = 0;
      globalThis.fetch = (async () => {
        if (++sends === 1) {
          const headers = quota();
          headers.set("content-type", "text/event-stream");
          return new Response(new ReadableStream<Uint8Array>({
            pull(controller) { controller.error(Object.assign(new Error("fixture pre-output reset"), { code: "ECONNRESET" })); },
          }, { highWaterMark: 0 }), { headers });
        }
        return Response.json({ error: { type: "rate_limit_error", message: "fixture" } },
          { status: 429, headers: { "x-should-retry": "false", "retry-after": "120" } });
      }) as typeof fetch;
      const response = await turn(admit(KEY_A));
      expect(sends).toBe(2);
      expect(response.status).toBe(429);
      await response.text();
      expect((await read(KEY_A)).status).toBe(404);
    });

    test("a delivery that throws withdraws the pair an earlier response established", async () => {
      globalThis.fetch = (async () => completed(quota())) as typeof fetch;
      await (await turn(admit(KEY_A))).text();
      expect((await read(KEY_A)).status).toBe(200);
      const failure = spyOn(delivery, "deliverPassthroughResponse").mockRejectedValue(new Error("fixture delivery failure"));
      try {
        await turn(admit(KEY_A)).then(response => response.text(), () => undefined);
      } finally { failure.mockRestore(); }
      expect((await read(KEY_A)).status).toBe(404);
    });

    test("a request refused before any send withdraws the pair an earlier response established", async () => {
      globalThis.fetch = (async () => completed(quota())) as typeof fetch;
      await (await turn(admit(KEY_A))).text();
      expect((await read(KEY_A)).status).toBe(200);
      let sends = 0;
      globalThis.fetch = (async () => { sends++; return completed(quota()); }) as typeof fetch;
      markAccountNeedsReauth(POOL);
      try {
        const refused = await turn(admit(KEY_A));
        expect(refused.ok).toBe(false);
        await refused.text();
      } finally { clearAccountNeedsReauth(POOL); }
      expect(sends).toBe(0);
      expect((await read(KEY_A)).status).toBe(404);
    });

    test("nested turns never publish; the external turn settles only from what its caller is given", async () => {
      globalThis.fetch = (async () => completed(quota("1900000000", "1900500000"))) as typeof fetch;
      // A bridge, JEV or compact synthetic turn runs handleResponses with the caller admission but no external scope.
      await (await handleResponses(new Request("http://localhost/v1/responses", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "gpt-5.5", stream: true, store: false, input: "nested" }),
      }), poolConfig(), { model: "", provider: "" }, { admission: admit(KEY_A) })).text();
      expect((await read(KEY_A)).status).toBe(404);
      const inner = (admission: DataPlaneAdmission) => handleResponses(new Request("http://localhost/v1/responses", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "gpt-5.5", stream: true, store: false, input: "inner" }),
      }), poolConfig(), { model: "", provider: "" }, { admission }).then(async response => { await response.text(); return response; });
      // A combo hop or compact rewrite gives the caller something other than the inner delivery.
      for (const given of [
        new Response("{}", { status: 200 }),
        new Response("{}", { status: 200, headers: quota("1900000001", "1900500000") }),
        new Response("{}", { status: 502, headers: quota("1900000000", "1900500000") }),
      ]) {
        await settleExternalResponsesTurn(admit(KEY_A), async () => { await inner(admit(KEY_A)); return given; });
        expect((await read(KEY_A)).status).toBe(404);
      }
      // Given the inner delivery's reset headers, the caller is told which account they came from.
      await settleExternalResponsesTurn(admit(KEY_A), async () => {
        await inner(admit(KEY_A));
        return new Response("{}", { status: 200, headers: quota("1900000000", "1900500000") });
      });
      expect((await (await read(KEY_A)).json()).upstreamAccountKey).toBe(keyOf("work-pool"));
    });

    test("a thrown turn withdraws, and only the outermost external turn settles", async () => {
      settleRelayedCodexQuota(admit(KEY_A), serving("work-a"), new Response(null, { headers: quota() }));
      expect((await read(KEY_A)).status).toBe(200);
      await settleExternalResponsesTurn(admit(KEY_A), async () => { throw new Error("fixture turn failure"); }).catch(() => undefined);
      expect((await read(KEY_A)).status).toBe(404);
      globalThis.fetch = (async () => completed(quota("1900000000", "1900500000"))) as typeof fetch;
      await settleExternalResponsesTurn(admit(KEY_A), async () => {
        await settleExternalResponsesTurn(admit(KEY_A), async () => {
          await (await handleResponses(new Request("http://localhost/v1/responses", {
            method: "POST", headers: { "content-type": "application/json" },
            body: JSON.stringify({ model: "gpt-5.5", stream: true, store: false, input: "nested external" }),
          }), poolConfig(), { model: "", provider: "" }, { admission: admit(KEY_A) })).text();
          return new Response("{}", { status: 200, headers: quota("1900000000", "1900500000") });
        });
        return new Response("{}", { status: 200 });
      });
      expect((await read(KEY_A)).status).toBe(404);
    });

    test("the real server settles a /v1/responses turn and serves the pair on /v1/upstream-account", async () => {
      // A non-loopback bind enforces data keys, so the turn is admitted as the configured link key, not loopback.
      saveConfig({ ...poolConfig(), port: 0, hostname: "0.0.0.0" } as OcxConfig);
      const realFetch = originalFetch;
      let upstream = 0;
      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (/^http:\/\/(127\.0\.0\.1|localhost|0\.0\.0\.0)[:/]/.test(url)) return realFetch(input, init);
        upstream++;
        return completed(quota("1900000000", "1900500000"));
      }) as typeof fetch;
      const server = startServer(0);
      try {
        const turnResponse = await fetch(new URL("/v1/responses", server.url), { method: "POST",
          headers: { "content-type": "application/json", "x-opencodex-api-key": KEY_A },
          body: JSON.stringify({ model: "gpt-5.5", stream: true, store: false, input: "fixture routed turn" }) });
        expect(turnResponse.status).toBe(200);
        await turnResponse.text();
        expect(upstream).toBeGreaterThan(0);
        const read = await fetch(new URL(UPSTREAM_ACCOUNT_PATH, server.url), { headers: { "x-opencodex-api-key": KEY_A } });
        expect(read.status).toBe(200);
        expect(await read.json()).toMatchObject({ upstreamAccountKey: keyOf("work-pool"), resetAt: { primary: 1900000000, secondary: 1900500000 } });
        expect((await fetch(new URL(UPSTREAM_ACCOUNT_PATH, server.url), { headers: { "x-opencodex-api-key": KEY_B } })).status).toBe(404);
      } finally { await server.stop(true); }
    });
  });
});
describe("turn order", () => {
  const delivered = (workspace: string, primary: string) => {
    const response = new Response(null, { headers: quota(primary, "1900500000") });
    noteDeliveredCodexQuota(serving(workspace), response);
    return response;
  };

  test("a superseded WebSocket turn neither publishes what was never sent nor erases the newer pair", async () => {
    let olderCurrent = true;
    const older = openExternalResponsesTurn(admit(KEY_A), () => olderCurrent);
    const olderResponse = await older.run(async () => delivered("work-old", "1900000001"));
    // A newer response.create supersedes the older turn before its response is handed to the socket.
    olderCurrent = false;
    const newer = openExternalResponsesTurn(admit(KEY_A));
    newer.commit(await newer.run(async () => delivered("work-new", "1900000002")));
    older.commit(olderResponse);
    expect((await (await read(KEY_A)).json()).upstreamAccountKey).toBe(keyOf("work-new"));
    const failing = openExternalResponsesTurn(admit(KEY_A), () => false);
    await failing.run(async () => { throw new Error("superseded turn failure"); }).catch(() => undefined);
    failing.commit(new Response(null, { status: 502 }));
    expect((await (await read(KEY_A)).json()).upstreamAccountKey).toBe(keyOf("work-new"));
  });

  test("an earlier turn that finishes later can neither overwrite nor erase a newer turn's pair", async () => {
    const older = openExternalResponsesTurn(admit(KEY_A));
    const newer = openExternalResponsesTurn(admit(KEY_A));
    const olderResponse = await older.run(async () => delivered("work-old", "1900000001"));
    newer.commit(await newer.run(async () => delivered("work-new", "1900000002")));
    older.commit(olderResponse);
    expect((await (await read(KEY_A)).json()).upstreamAccountKey).toBe(keyOf("work-new"));
    older.commit(new Response(null, { status: 502 }));
    await older.run(async () => { throw new Error("late failure"); }).catch(() => undefined);
    expect((await (await read(KEY_A)).json()).upstreamAccountKey).toBe(keyOf("work-new"));
  });
});
describe("WebSocket commit point and eviction", () => {
  const settlement = (order: string[]) => ({ onFirstSendAccepted: () => { order.push("commit"); } });
  function socket(order: string[], result?: number) {
    return { readyState: 1, getBufferedAmount: () => 0, send: (payload: string) => { order.push("send:" + payload.slice(0, 20)); return result ?? payload.length; },
      data: {} } as unknown as Parameters<typeof sendResponseToWebSocket>[0];
  }
  const slowBody = (text: string, onRead: () => void) => new ReadableStream<Uint8Array>({
    pull(controller) { onRead(); controller.enqueue(new TextEncoder().encode(text)); controller.close(); },
  });

  test.each(["accepted", "dropped", "stale"])("thrown WS turn waits for mapped error: %s", async mode => {
    recordRelayedCodexQuota(admit(KEY_A), serving("work-a"), quota());
    let current = true;
    const turn = openExternalResponsesTurn(admit(KEY_A), () => current);
    await expect(turn.run(async () => { throw new Error("cooldown"); })).rejects.toThrow("cooldown");
    expect((await read(KEY_A)).status).toBe(200);
    current = mode !== "stale";
    const order: string[] = [];
    const ws = socket(order, mode === "dropped" ? 0 : 1);
    const send = () => sendMappedTurnError(ws, () => current, turn, 429, { message: "cooldown" });
    if (mode === "dropped") expect(send).toThrow(WsSendDroppedError);
    else send();
    expect(order).toHaveLength(current ? 1 : 0);
    expect((await read(KEY_A)).status).toBe(mode === "accepted" ? 404 : 200);
  });

  test("an accepted WS success cannot settle again on a later failure", async () => {
    recordRelayedCodexQuota(admit(KEY_A), serving("work-a"), quota());
    const turn = openExternalResponsesTurn(admit(KEY_A), () => true);
    turn.commit(new Response(null));
    turn.commit(new Response(null, { status: 502 }));
    expect((await read(KEY_A)).status).toBe(200);
  });

  test("a turn superseded while its error body or stream is read never commits or writes", async () => {
    for (const response of [
      (flip: () => void) => new Response(slowBody(JSON.stringify({ error: { message: "x" } }), flip), { status: 502 }),
      (flip: () => void) => new Response(slowBody("event: response.created\ndata: {\"type\":\"response.created\"}\n\n", flip),
        { headers: { "content-type": "text/event-stream" } }),
    ]) {
      const order: string[] = [];
      let current = true;
      await sendResponseToWebSocket(socket(order), response(() => { current = false; }), () => current, settlement(order));
      expect(order).toEqual([]);
    }
  });

  test("an unrelated control error cannot commit a pending SSE turn", async () => {
    const order: string[] = [];
    const ws = socket(order);
    let current = true;
    let finish!: () => void;
    const body = new ReadableStream<Uint8Array>({ start(controller) { finish = () => controller.close(); } });
    const sent = sendResponseToWebSocket(ws, new Response(body, { headers: { "content-type": "text/event-stream" } }), () => current, settlement(order));
    sendJsonFrame(ws, { type: "error", status: 400 });
    current = false;
    finish();
    await sent;
    expect(order).toHaveLength(1);
    expect(order[0]).toStartWith("send:");
  });

  test("a bridge 502 settles as failure only when it is the first accepted frame", async () => {
    for (const body of ["", 'data: {"type":"response.created"}\n\n']) {
      const order: string[] = [];
      const response = new Response(body, { headers: { "content-type": "text/event-stream" } });
      await sendResponseToWebSocket(socket(order), response, () => true, {
        onFirstSendAccepted: (given: Response) => { order.push(`commit:${given.status}`); },
      });
      expect(order[0]).toStartWith("send:");
      expect(order.filter(entry => entry.startsWith("commit:"))).toEqual([body ? "commit:200" : "commit:502"]);
    }
  });

  test.each([
    ["application/json", '{"id":'],
    ["text/plain", '{"id":'],
    ["application/json", "null"],
    ["application/json", "[]"],
    ["application/json", "42"],
  ])("malformed JSON (%s, %s) commits a 502 after acceptance", async (contentType, body) => {
    const order: string[] = [];
    const response = new Response(body, { headers: { "content-type": contentType } });
    await sendResponseToWebSocket(socket(order), response, () => true, {
      onFirstSendAccepted: given => { order.push(`commit:${given.status}`); },
    });
    expect(order).toEqual([expect.stringContaining('send:{"type":"error"'), "commit:502"]);
  });

  test.each(["accepted", "dropped", "stale"])("untyped prefix read failure: %s", async mode => {
    const order: string[] = [];
    let current = true;
    const response = new Response(new ReadableStream({ pull(controller) {
      current = mode !== "stale";
      controller.error(new Error("read failed"));
    } }));
    const sending = sendResponseToWebSocket(socket(order, mode === "dropped" ? 0 : 1), response, () => current, {
      onTerminal: result => { order.push(result); },
      onFirstSendAccepted: given => { order.push(`commit:${given.status}`); },
    });
    if (mode === "dropped") await expect(sending).rejects.toThrow();
    else await sending;
    expect(order).toEqual(mode === "stale" ? [] : ["incomplete", expect.stringContaining('send:{"type":"error"'),
      ...(mode === "accepted" ? ["commit:502"] : [])]);
  });

  test("a dropped malformed JSON error propagates without committing", async () => {
    const order: string[] = [];
    const response = new Response("{", { headers: { "content-type": "application/json" } });
    await expect(sendResponseToWebSocket(socket(order, 0), response, () => true, settlement(order))).rejects.toThrow();
    expect(order).toEqual([expect.stringContaining('send:{"type":"error"')]);
  });

  test("a dropped first frame cannot commit even on a later error send", async () => {
    const order: string[] = [];
    const ws = socket(order, 0);
    const response = () => new Response("{}", { status: 502 });
    await expect(sendResponseToWebSocket(ws, response(), () => true, settlement(order))).rejects.toThrow();
    ws.send = socket(order).send;
    await sendResponseToWebSocket(ws, response(), () => true);
    expect(order).not.toContain("commit");
  });

  test.each([1, -1])("a current turn commits exactly once immediately after first acceptance (%i)", async result => {
    const order: string[] = [];
    await sendResponseToWebSocket(socket(order, result), new Response(JSON.stringify({ error: { message: "x" } }), { status: 502 }), () => true, settlement(order));
    expect(order[0]).toStartWith("send:");
    expect(order[1]).toBe("commit");
    expect(order.filter(entry => entry === "commit")).toHaveLength(1);
    expect(order.length).toBeGreaterThan(1);
  });

  test("evicting a principal's turn mark cannot let its older in-flight turn erase the newer pair", async () => {
    const older = openExternalResponsesTurn(admit(KEY_A));
    const newer = openExternalResponsesTurn(admit(KEY_A));
    newer.commit(await newer.run(async () => {
      const response = new Response(null, { headers: quota("1900000002", "1900500000") });
      noteDeliveredCodexQuota(serving("work-new"), response);
      return response;
    }));
    for (let index = 0; index < 600; index++) {
      const other = openExternalResponsesTurn({ kind: "configured", keyId: "k" + index, source: "dedicated", contextPrincipalId: "other-" + index });
      other.commit(new Response(null, { status: 502 }));
    }
    older.commit(new Response(null, { status: 502 }));
    expect((await (await read(KEY_A)).json()).upstreamAccountKey).toBe(keyOf("work-new"));
  });
});
