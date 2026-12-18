import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openAgySessionStore, sessionKey } from "../../src/adapters/agy-acp/continuation";
import { resolveAgyAcpPrincipalSeed } from "../../src/server/agy-acp-principal";
import { resolveResponsesApiAuth } from "../../src/server/auth-cors";
import { leaseKeyFingerprint } from "../../src/lib/link-lease-keys";
import type { OcxParsedRequest } from "../../src/types";
import { removeTreeWithRetry } from "../helpers/remove-tree";

const fixtureKey = "fixture-agy-principal-key";
const keys = [{ id: "fixture", name: "Fixture", key: fixtureKey, createdAt: "2026-01-01T00:00:00Z" }];
const request = (token?: string) => new Request("http://localhost/v1/responses", {
  headers: token ? { "x-opencodex-api-key": token } : {},
});

function seed(hostname: string, req: Request) {
  const config = { hostname, apiKeys: keys };
  const admission = resolveResponsesApiAuth(req, config);
  return resolveAgyAcpPrincipalSeed(req, config, admission ?? undefined);
}

describe("durable ACP request ownership", () => {
  test("a supplied session ID does not grant an unauthenticated remote caller a local identity", () => {
    const req = new Request("http://localhost/v1/responses", {
      headers: { "session-id": crypto.randomUUID(), "x-forwarded-for": "127.0.0.1", "x-opencodex-agy-new-session": "true" },
    });
    expect(seed("0.0.0.0", req)).toBeUndefined();
    expect(seed("0.0.0.0", request("wrong-key"))).toBeUndefined();
    expect(seed("0.0.0.0", request(fixtureKey))).toBeDefined();
  });

  test("an admitted ephemeral Link lease cannot acquire a durable ACP principal", () => {
    const token = crypto.randomUUID();
    const req = request(token);
    const config = { hostname: "0.0.0.0", apiKeys: keys, linkIngress: {
      allowedKeyIds: new Set<string>(), leaseKeys: [{ keyId: "lease", fingerprint: leaseKeyFingerprint(token) }],
    } };
    const admission = resolveResponsesApiAuth(req, config);
    expect(admission).toMatchObject({ kind: "configured", keyId: "lease" });
    expect(resolveAgyAcpPrincipalSeed(req, config, admission ?? undefined)).toBeUndefined();
  });

  test("the same thread maps to a saved native ID in a new process, without collapsing callers", async () => {
    const home = mkdtempSync(join(tmpdir(), "ocx-agy-principal-restart-"));
    const thread = crypto.randomUUID();
    const local = seed("127.0.0.1", request());
    const keyed = seed("0.0.0.0", request(fixtureKey));
    expect(local).toBeDefined();
    expect(keyed).toBeDefined();
    expect(local).not.toBe(keyed);
    try {
      const original = openAgySessionStore(home);
      try {
        for (const [owner, nativeId] of [[local, "fixture-local-id"], [keyed, "fixture-keyed-id"]] as const) {
          const key = sessionKey({ _agyAcpPrincipalSeed: owner, _agyAcpThreadId: thread } as OcxParsedRequest, original.principalSecret);
          expect(key).toBeDefined();
          const lease = `${process.pid}:${crypto.randomUUID()}`;
          expect(original.reserveCreation(key!, "fixture-scope", lease)).toBe(true);
          expect(original.bind(key!, lease, nativeId)).toBe(true);
          original.releasePreparation(key!, lease);
        }
      } finally { original.close(); }
      const proc = Bun.spawn([process.execPath, "--eval", `
        import { openAgySessionStore, sessionKey } from ${JSON.stringify(new URL("../../src/adapters/agy-acp/continuation.ts", import.meta.url).href)};
        import { resolveAgyAcpPrincipalSeed } from ${JSON.stringify(new URL("../../src/server/agy-acp-principal.ts", import.meta.url).href)};
        import { resolveResponsesApiAuth } from ${JSON.stringify(new URL("../../src/server/auth-cors.ts", import.meta.url).href)};
        const store = openAgySessionStore(${JSON.stringify(home)});
        try {
          const thread = ${JSON.stringify(thread)};
          const apiKeys = ${JSON.stringify(keys)};
          const ids = [false, true].map(keyed => {
            const req = new Request("http://localhost/v1/responses", { headers: keyed ? { "x-opencodex-api-key": apiKeys[0].key } : {} });
            const config = { hostname: keyed ? "0.0.0.0" : "127.0.0.1", apiKeys };
            const admission = resolveResponsesApiAuth(req, config);
            const owner = resolveAgyAcpPrincipalSeed(req, config, admission);
            return store.get(sessionKey({ _agyAcpPrincipalSeed: owner, _agyAcpThreadId: thread }, store.principalSecret))?.id;
          });
          process.stdout.write(JSON.stringify(ids));
        } finally { store.close(); }
      `], { stdout: "pipe", stderr: "pipe" });
      const [stdout, stderr, exitCode] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
      if (exitCode !== 0) throw new Error(stderr);
      expect(JSON.parse(stdout)).toEqual(["fixture-local-id", "fixture-keyed-id"]);
    } finally { await removeTreeWithRetry(home); }
  });
});
