/**
 * Active dashboard reads share the admission probe; passive reads only publish its observations.
 */
import { afterEach, beforeEach, expect, setSystemTime, spyOn, test } from "bun:test";
import * as authApi from "../../src/codex/auth-api";
import { captureMainAccountIdentityGeneration } from "../../src/codex/main-account-cache";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { claudeUsagePreflight, currentClaudeIdentityKey, recordClaudeUsageRefusal, setClaudeIdentityForTests } from "../../src/adapters/claude-cli/usage-admission";
import { runPassiveRead } from "../../src/lib/passive-read";
import { clearProviderQuotaCache, fetchProviderQuotaReports, flushProviderQuotaObservationsForTests } from "../../src/providers/quota";
import { listPassiveKeyLimits } from "../../src/providers/passive-key-observation";
import { setProviderQuotaBeforePublishForTests } from "../../src/providers/quota/report-cache";
import { peekClaudeUsageObservation, saveClaudeUsageSnapshot } from "../../src/providers/claude-cli-usage-state";
import { setQuotaResetSink } from "../../src/quota/reset-observer";
import { resetQuotaResetStoreForTests } from "../../src/quota/reset-seen-store";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import type { ProviderQuotaResponse } from "../../src/providers/quota/report-cache";
import type { OcxConfig } from "../../src/types";

const ACCOUNT_A = "a".repeat(64);
const ACCOUNT_B = "b".repeat(64);
const originalHome = process.env.OPENCODEX_HOME;
const originalFetch = globalThis.fetch;
let home: string;
let fetchCalls: number;
/** The Claude Code sign-in the seam reports; null is signed out. */
let signedIn: string | null;

function config(): OcxConfig {
  return {
    defaultProvider: "claude-cli",
    providers: {
      "claude-cli": {
        adapter: "claude-cli",
        authMode: "key",
        baseUrl: "https://api.anthropic.com",
      },
    },
  } as unknown as OcxConfig;
}

function seedObservation(observedAt: number): void {
  writeFileSync(join(home, "claude-usage-admission.json"), JSON.stringify({
    identity: ACCOUNT_A,
    checkedAt: observedAt,
    quota: {
      fiveHourPercent: 1,
      fiveHourResetAt: observedAt + 3_600_000,
      weeklyPercent: 51,
      weeklyResetAt: observedAt + 86_400_000,
      customWindows: [{ label: "Fable", scope: "model", percent: 48, resetAt: observedAt + 86_400_000 }],
      updatedAt: observedAt,
    },
  }));
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "ocx-claude-cli-quota-"));
  process.env.OPENCODEX_HOME = home;
  clearProviderQuotaCache();
  resetQuotaResetStoreForTests();
  signedIn = ACCOUNT_A;
  setClaudeIdentityForTests(() => signedIn ? { key: signedIn } : null,
    async () => signedIn ? peekClaudeUsageObservation({ identity: signedIn })?.quota ?? null : null);
  fetchCalls = 0;
  // Even an active refresh must never call an HTTP endpoint.
  globalThis.fetch = (async () => {
    fetchCalls++;
    throw new Error("no upstream call may be made for a claude-cli quota row");
  }) as typeof globalThis.fetch;
});

afterEach(async () => {
  await flushProviderQuotaObservationsForTests();
  setProviderQuotaBeforePublishForTests(null);
  setQuotaResetSink(null);
  setClaudeIdentityForTests();
  setSystemTime();
  resetQuotaResetStoreForTests();
  globalThis.fetch = originalFetch;
  clearProviderQuotaCache();
  if (originalHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = originalHome;
  removeTreeWithRetry(home);
  expect(fetchCalls).toBe(0);
});

test("publishes the admission's subscription windows as an observed row", async () => {
  const observedAt = Date.now() - 5 * 60_000;
  seedObservation(observedAt);

  const row = (await fetchProviderQuotaReports(config())).reports
    .find(report => report.provider === "claude-cli");

  expect(row).toBeDefined();
  expect(row?.observed).toBe(true);
  expect(row?.source).toBe("claude-cli:subscription-observation");
  expect(row?.updatedAt).toBe(observedAt);
  expect(row?.quota.fiveHourPercent).toBe(1);
  expect(row?.quota.weeklyPercent).toBe(51);
  expect(row?.quota.customWindows).toEqual([
    { label: "Fable", scope: "model", percent: 48, resetAt: observedAt + 86_400_000 },
  ]);
});

test("passive reads retain the original timestamp past the last-good bound", async () => {
  const observedAt = Date.now() - 5.39 * 60 * 60_000;
  seedObservation(observedAt);

  await currentClaudeIdentityKey(true);
  const again = await runPassiveRead(() => fetchProviderQuotaReports(config(), true));
  const row = again.reports.find(report => report.provider === "claude-cli");

  expect(row).toBeDefined();
  // The age is reported, never re-stamped as now.
  expect(row?.updatedAt).toBe(observedAt);
});

test("ordinary dashboard rechecks a full Opus window after reset but a Sonnet launch does not", async () => {
  const now = Date.now();
  saveClaudeUsageSnapshot(join(home, "claude-usage-admission.json"), {
    identity: ACCOUNT_A, checkedAt: now - 10_000,
    quota: { updatedAt: now - 10_000, fiveHourPercent: 25,
      customWindows: [{ label: "Opus", scope: "model", percent: 100, resetAt: now - 1_000 }] },
  });
  let probes = 0;
  setClaudeIdentityForTests(() => ({ key: ACCOUNT_A }), async () => {
    probes++;
    return { updatedAt: Date.now(), fiveHourPercent: 25,
      customWindows: [{ label: "Opus", scope: "model", percent: 3, resetAt: now + 86_400_000 }] };
  });
  expect((await claudeUsagePreflight("sonnet")).state).toBe("available");
  expect(probes).toBe(0);
  const row = claudeRow(await fetchProviderQuotaReports(config()));
  expect(probes).toBe(1);
  expect(row?.quota.customWindows?.[0]).toMatchObject({ label: "Opus", percent: 3 });
});

test("dashboard and preflight share /usage, forced failure clears held percentages but keeps a refusal", async () => {
  let calls = 0;
  setClaudeIdentityForTests(() => ({ key: ACCOUNT_A }), async () => {
    calls++;
    if (calls === 3) throw new Error("private diagnostic");
    return { fiveHourPercent: calls === 1 ? 100 : 21, updatedAt: Date.now() };
  });
  expect(claudeRow(await fetchProviderQuotaReports(config()))?.quota.fiveHourPercent).toBe(100);
  expect((await claudeUsagePreflight("opus")).state).toBe("exhausted");
  expect(calls).toBe(1);
  expect(claudeRow(await fetchProviderQuotaReports(config(), true))?.quota.fiveHourPercent).toBe(21);
  expect((await claudeUsagePreflight("opus")).state).toBe("available");
  const until = Date.now() + 120_000;
  await recordClaudeUsageRefusal("", {}, until, ACCOUNT_A);
  expect(claudeRow(await fetchProviderQuotaReports(config(), true))).toBeUndefined();
  expect(claudeRow(await fetchProviderQuotaReports(config()))).toBeUndefined();
  expect(await claudeUsagePreflight("opus")).toMatchObject({ state: "exhausted", resetAt: until });
  expect(calls).toBe(3);
});

test("a refusal write cannot renew a stale dashboard measurement", async () => {
  seedObservation(Date.now() - 120_000);
  const until = Date.now() + 600_000;
  setClaudeIdentityForTests(() => ({ key: ACCOUNT_A }), async () => ({ weeklyPercent: 11, updatedAt: Date.now() }));
  await recordClaudeUsageRefusal("", {}, until, ACCOUNT_A);
  expect(claudeRow(await fetchProviderQuotaReports(config()))?.quota.weeklyPercent).toBe(11);
  expect(await claudeUsagePreflight("opus")).toMatchObject({ state: "exhausted", resetAt: until });
});

test("a refusal write cannot publish old percentages after a discarded forced refresh", async () => {
  seedObservation(Date.now());
  setClaudeIdentityForTests(() => ({ key: signedIn! }), async () => {
    signedIn = ACCOUNT_B;
    await currentClaudeIdentityKey(true);
    signedIn = ACCOUNT_A;
    await recordClaudeUsageRefusal("", {}, Date.now() + 600_000, ACCOUNT_A);
    return { weeklyPercent: 11, updatedAt: Date.now() };
  });
  expect(claudeRow(await fetchProviderQuotaReports(config(), true))).toBeUndefined();
});

test("returning account's refusal does not borrow another account's usage freshness", async () => {
  const now = Date.now(), refusalUntil = now + 90_000;
  saveClaudeUsageSnapshot(join(home, "claude-usage-admission.json"), { identity: ACCOUNT_A, checkedAt: now, refusalUntil });
  const probes: string[] = [];
  setClaudeIdentityForTests(() => ({ key: signedIn! }), async () => {
    probes.push(signedIn!);
    return { weeklyPercent: signedIn === ACCOUNT_A ? 12 : 34, updatedAt: Date.now() };
  });
  signedIn = ACCOUNT_B;
  expect(claudeRow(await fetchProviderQuotaReports(config(), true))?.quota.weeklyPercent).toBe(34);
  signedIn = ACCOUNT_A;
  await currentClaudeIdentityKey(true);
  expect(claudeRow(await fetchProviderQuotaReports(config()))?.quota.weeklyPercent).toBe(12);
  expect(probes).toEqual([ACCOUNT_B, ACCOUNT_A]);
  expect(await claudeUsagePreflight("")).toMatchObject({ state: "exhausted", resetAt: refusalUntil });
});

test("ordinary dashboard renews stale measurements during a live refusal", async () => {
  const checkedAt = Date.now() - 120_000, refusalUntil = Date.now() + 600_000;
  saveClaudeUsageSnapshot(join(home, "claude-usage-admission.json"), {
    identity: ACCOUNT_A, checkedAt, refusalUntil, quota: { weeklyPercent: 78, updatedAt: checkedAt },
  });
  setClaudeIdentityForTests(() => ({ key: ACCOUNT_A }), async () => ({ weeklyPercent: 11, updatedAt: Date.now() }));
  expect(claudeRow(await fetchProviderQuotaReports(config()))?.quota.weeklyPercent).toBe(11);
  expect(await claudeUsagePreflight("opus")).toMatchObject({ state: "exhausted", resetAt: refusalUntil });
});

test("discarded forced probe never substitutes the new identity's prior snapshot", async () => {
  const checkedAt = Date.now() - 120_000;
  saveClaudeUsageSnapshot(join(home, "claude-usage-admission.json"), {
    identity: ACCOUNT_B, checkedAt, quota: { weeklyPercent: 78, updatedAt: checkedAt },
  });
  setClaudeIdentityForTests(() => ({ key: signedIn! }), async () => {
    signedIn = ACCOUNT_B;
    return { weeklyPercent: 11, updatedAt: Date.now() };
  });
  expect(claudeRow(await fetchProviderQuotaReports(config(), true))).toBeUndefined();
});

test("dashboard cache keys and report ownership never read an ignored API key", async () => {
  const cfg = config();
  let reads = 0;
  Object.defineProperty(cfg.providers["claude-cli"]!, "apiKey", { get() { reads++; return undefined; } });
  seedObservation(Date.now());
  expect(claudeRow(await fetchProviderQuotaReports(cfg, true))).toBeDefined();
  expect(claudeRow(await fetchProviderQuotaReports(cfg))).toBeDefined();
  expect(listPassiveKeyLimits(cfg)).toEqual([]);
  expect(reads).toBe(0);
});

test("preflight and a simultaneous dashboard refresh join one probe and discard a switched account", async () => {
  const started = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
  let probes = 0;
  setClaudeIdentityForTests(() => ({ key: signedIn! }), async () => {
    probes++;
    started.resolve();
    await finish.promise;
    return { fiveHourPercent: 100, updatedAt: Date.now() };
  });
  const dashboard = fetchProviderQuotaReports(config(), true);
  await started.promise;
  const turn = claudeUsagePreflight("opus");
  await Bun.sleep(0);
  signedIn = ACCOUNT_B;
  finish.resolve();
  expect((await turn).state).toBe("unknown");
  expect(claudeRow(await dashboard)).toBeUndefined();
  expect(peekClaudeUsageObservation()).toBeNull();
  expect(probes).toBe(1);
});

test("a switch before launch attributes a structured refusal to B despite cached A usage", async () => {
  seedObservation(Date.now());
  expect((await claudeUsagePreflight("sonnet")).state).toBe("available");
  signedIn = ACCOUNT_B;
  await claudeUsagePreflight("sonnet");
  await recordClaudeUsageRefusal("", {}, Date.now() + 60_000);
  expect((await claudeUsagePreflight("sonnet")).state).toBe("exhausted");
  signedIn = ACCOUNT_A;
  expect((await claudeUsagePreflight("sonnet")).state).not.toBe("exhausted");
});

test("late refusal for the old launch never cools down the new sign-in", async () => {
  signedIn = ACCOUNT_B;
  await recordClaudeUsageRefusal("", {}, Date.now() + 120_000, ACCOUNT_A);
  expect(peekClaudeUsageObservation()).toBeNull();
});

test("reports nothing without a usable probe", async () => {
  const response = await fetchProviderQuotaReports(config());

  expect(response.reports.some(report => report.provider === "claude-cli")).toBe(false);
});

test("forced refresh publishes newer percentages and their observation time", async () => {
  const observedAt = Date.now() - 60_000;
  seedObservation(observedAt);
  await fetchProviderQuotaReports(config());
  const updatedAt = observedAt + 30_000;
  saveClaudeUsageSnapshot(join(home, "claude-usage-admission.json"), {
    identity: ACCOUNT_A, checkedAt: updatedAt,
    quota: { fiveHourPercent: 23, weeklyPercent: 64, updatedAt },
  });

  const row = (await fetchProviderQuotaReports(config(), true)).reports
    .find(report => report.provider === "claude-cli");
  expect(row?.quota.fiveHourPercent).toBe(23);
  expect(row?.quota.weeklyPercent).toBe(64);
  expect(row?.updatedAt).toBe(updatedAt);
});

test.each([false, true])("forced refresh clears the prior account's quota when the signed-in account's snapshot has no windows (%s)", async emptyQuota => {
  const observedAt = Date.now() - 60_000;
  seedObservation(observedAt);
  expect((await fetchProviderQuotaReports(config())).reports).toHaveLength(1);
  const checkedAt = observedAt + 30_000;
  signedIn = ACCOUNT_B;
  saveClaudeUsageSnapshot(join(home, "claude-usage-admission.json"), {
    identity: ACCOUNT_B, checkedAt,
    ...(emptyQuota ? { quota: { updatedAt: checkedAt } } : {}),
  });

  const response = await fetchProviderQuotaReports(config(), true);
  expect(response.reports.some(report => report.provider === "claude-cli")).toBe(false);
});

const claudeRow = (response: ProviderQuotaResponse) => response.reports.find(report => report.provider === "claude-cli");
const transitions = [["sign-out", null], ["account switch", ACCOUNT_B]] as const;

test.each(transitions)("%s clears the previous account's report on a forced refresh", async (_, next) => {
  seedObservation(Date.now() - 60_000);
  expect(claudeRow(await fetchProviderQuotaReports(config()))?.quota.weeklyPercent).toBe(51);
  signedIn = next;

  expect(claudeRow(await fetchProviderQuotaReports(config(), true))).toBeUndefined();
});

test.each(transitions)("%s seen by a later sign-in read drops the cached report without a forced refresh", async (_, next) => {
  seedObservation(Date.now() - 60_000);
  expect(claudeRow(await fetchProviderQuotaReports(config()))?.quota.weeklyPercent).toBe(51);
  signedIn = next;
  // Stands in for the next turn's admission check, which reads the sign-in on its own.
  expect(await currentClaudeIdentityKey(true)).toBe(next);

  expect(claudeRow(await fetchProviderQuotaReports(config()))).toBeUndefined();
});

test.each(transitions)("%s drops the cached report on a plain dashboard read once the sign-in cache expires", async (_, next) => {
  const start = Date.now();
  seedObservation(start - 60_000);
  expect(claudeRow(await fetchProviderQuotaReports(config()))?.quota.weeklyPercent).toBe(51);
  signedIn = next;
  // Past the one-minute sign-in cache, still inside the five-minute report cache.
  setSystemTime(start + 61_000);

  expect(claudeRow(await fetchProviderQuotaReports(config()))).toBeUndefined();
});

test("after an account switch the report shows only the new account's own windows", async () => {
  const statePath = join(home, "claude-usage-admission.json");
  seedObservation(Date.now() - 60_000);
  await fetchProviderQuotaReports(config());
  signedIn = ACCOUNT_B;
  const checkedAt = Date.now();
  saveClaudeUsageSnapshot(statePath, { identity: ACCOUNT_B, checkedAt, quota: { weeklyPercent: 7, updatedAt: checkedAt } });
  expect(claudeRow(await fetchProviderQuotaReports(config(), true))?.quota.weeklyPercent).toBe(7);

  // Back on A, whose snapshot the B check replaced: B's windows must not be shown as A's.
  signedIn = ACCOUNT_A;
  expect(claudeRow(await fetchProviderQuotaReports(config(), true))).toBeUndefined();
});

test.each([ACCOUNT_A, ACCOUNT_B])("display-only Claude CLI snapshots never trigger resets across identity %#", async identity => {
  const resets: unknown[] = [];
  setQuotaResetSink(event => resets.push(event));
  const checkedAt = Date.now();
  const statePath = join(home, "claude-usage-admission.json");
  saveClaudeUsageSnapshot(statePath, {
    identity: ACCOUNT_A, checkedAt,
    quota: { fiveHourPercent: 90, fiveHourResetAt: checkedAt + 3_600_000, updatedAt: checkedAt },
  });
  await fetchProviderQuotaReports(config(), true);
  await flushProviderQuotaObservationsForTests();
  signedIn = identity;
  saveClaudeUsageSnapshot(statePath, {
    identity, checkedAt: checkedAt + 1000,
    quota: { fiveHourPercent: 10, fiveHourResetAt: checkedAt + 3_600_000, updatedAt: checkedAt + 1000 },
  });
  const response = await fetchProviderQuotaReports(config(), true);
  await flushProviderQuotaObservationsForTests();
  expect(response.reports[0]?.quota.fiveHourPercent).toBe(10);
  expect(resets).toEqual([]);
});

test("overlapping sign-in reads publish the newer account after an older sign-out finishes", async () => {
  let release!: (value: null) => void;
  let started!: () => void;
  const waiting = new Promise<void>(resolve => { started = resolve; });
  let mode: "a" | "wait" | "b" = "a";
  setClaudeIdentityForTests(() => {
    if (mode === "wait") { started(); return new Promise<null>(resolve => { release = resolve; }); }
    return { key: mode === "a" ? ACCOUNT_A : ACCOUNT_B };
  }, async () => ({ weeklyPercent: 51, updatedAt: Date.now() }));
  seedObservation(Date.now() - 60_000);
  expect(claudeRow(await fetchProviderQuotaReports(config()))?.quota.weeklyPercent).toBe(51);
  mode = "wait";
  const older = fetchProviderQuotaReports(config(), true);
  await waiting;
  mode = "b";
  const now = Date.now();
  saveClaudeUsageSnapshot(join(home, "claude-usage-admission.json"), { identity: ACCOUNT_B, checkedAt: now, quota: { weeklyPercent: 7, updatedAt: now } });
  expect(await currentClaudeIdentityKey(true)).toBe(ACCOUNT_B);
  release(null);
  await older;
  expect(claudeRow(await fetchProviderQuotaReports(config()))?.quota.weeklyPercent).toBe(7);
});

test("publication uses the identity recorded after collection", async () => {
  seedObservation(Date.now() - 60_000);
  setProviderQuotaBeforePublishForTests(async () => {
    signedIn = ACCOUNT_B;
    const now = Date.now();
    saveClaudeUsageSnapshot(join(home, "claude-usage-admission.json"), { identity: ACCOUNT_B, checkedAt: now, quota: { weeklyPercent: 7, updatedAt: now } });
    await currentClaudeIdentityKey(true);
  });
  expect(claudeRow(await fetchProviderQuotaReports(config(), true))?.quota.weeklyPercent).toBe(7);
});

test("concurrent readers both receive the reconciled Claude CLI observation", async () => {
  seedObservation(Date.now() - 60_000);
  let release!: () => void;
  let started!: () => void;
  const waiting = new Promise<void>(resolve => { release = resolve; });
  const entered = new Promise<void>(resolve => { started = resolve; });
  setProviderQuotaBeforePublishForTests(async () => { started(); await waiting; });
  const first = fetchProviderQuotaReports(config());
  await entered;
  const second = fetchProviderQuotaReports(config());
  await new Promise(resolve => setTimeout(resolve, 10));
  release();
  const [one, two] = await Promise.all([first, second]);
  expect(claudeRow(one)?.quota.weeklyPercent).toBe(51);
  expect(claudeRow(two)?.quota.weeklyPercent).toBe(51);
});

test("a cached empty report becomes the newly recorded account without a forced refresh", async () => {
  signedIn = null;
  expect(claudeRow(await fetchProviderQuotaReports(config(), true))).toBeUndefined();
  signedIn = ACCOUNT_B;
  const now = Date.now();
  saveClaudeUsageSnapshot(join(home, "claude-usage-admission.json"), { identity: ACCOUNT_B, checkedAt: now, quota: { weeklyPercent: 7, updatedAt: now } });
  await currentClaudeIdentityKey(true);
  expect(claudeRow(await fetchProviderQuotaReports(config()))?.quota.weeklyPercent).toBe(7);
});

test.each([false, true])("slow Claude check cannot hold other quota rows past the dashboard deadline (forced: %s)", async forced => {
  const multi = config();
  multi.providers.openrouter = { adapter: "openai-chat", authMode: "key", baseUrl: "https://openrouter.ai/api/v1", apiKey: "synthetic-key" } as never;
  let requests = 0;
  globalThis.fetch = (async () => { requests++; return Response.json({ data: { limit: 20, limit_remaining: 10 } }); }) as typeof fetch;
  const start = Date.now();
  seedObservation(start);
  expect(claudeRow(await fetchProviderQuotaReports(multi))).toBeDefined();
  if (!forced) setSystemTime(start + 6 * 60_000);
  const started = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
  setClaudeIdentityForTests(() => ({ key: signedIn! }), async () => {
    started.resolve();
    await finish.promise;
    return { weeklyPercent: 22, updatedAt: Date.now() };
  });
  signedIn = ACCOUNT_B;
  const original = globalThis.setTimeout;
  let expire: (() => void) | undefined;
  globalThis.setTimeout = ((fn: () => void, ms: number, ...args: unknown[]) => {
    if (ms === 15_000) expire = fn;
    return original(fn, ms, ...args);
  }) as typeof setTimeout;
  const pending = fetchProviderQuotaReports(multi, forced);
  try {
    await started.promise;
    await Bun.sleep(0);
    expect(requests).toBe(2);
    expect(expire).toBeDefined();
    expire!();
    const result = await Promise.race([pending, Bun.sleep(500).then(() => null)]);
    expect(result?.reports.map(row => row.provider)).toEqual(["openrouter"]);
  } finally {
    globalThis.setTimeout = original;
    signedIn = ACCOUNT_A;
    await currentClaudeIdentityKey(true);
    finish.resolve();
    await pending;
    await Bun.sleep(0);
  }
  expect(peekClaudeUsageObservation()?.quota?.weeklyPercent).toBe(51);
});

test("forced Claude budget starts before a delayed Codex pool snapshot resolves", async () => {
  const multi = config();
  multi.providers.openai = { adapter: "openai-responses", authMode: "forward", baseUrl: "https://chatgpt.com/backend-api/codex", codexAccountMode: "pool" } as never;
  const pool = Promise.withResolvers<void>(), finish = Promise.withResolvers<null>();
  const snapshot = spyOn(authApi, "listCodexAuthAccountsSnapshot").mockImplementation(async () => {
    await pool.promise;
    return { mainIdentityGeneration: captureMainAccountIdentityGeneration(), accounts: [
      { id: "__main__", isMain: true, paused: false, plan: "plus", quota: { weeklyPercent: 31, updatedAt: Date.now() } },
    ] } as unknown as Awaited<ReturnType<typeof authApi.listCodexAuthAccountsSnapshot>>;
  });
  setClaudeIdentityForTests(() => ({ key: ACCOUNT_A }), () => finish.promise);
  const original = globalThis.setTimeout;
  let expire: (() => void) | undefined;
  globalThis.setTimeout = ((fn: () => void, ms: number, ...args: unknown[]) => {
    if (ms === 15_000) expire = fn;
    return original(fn, ms, ...args);
  }) as typeof setTimeout;
  const pending = fetchProviderQuotaReports(multi, true);
  try {
    await Bun.sleep(0);
    expect(snapshot).toHaveBeenCalled();
    expect(expire).toBeDefined();
    pool.resolve();
    expire!();
    const result = await Promise.race([pending, Bun.sleep(500).then(() => null)]);
    expect(result?.reports.map(row => row.provider)).toEqual(["openai"]);
  } finally {
    globalThis.setTimeout = original;
    pool.resolve();
    finish.resolve(null);
    await pending;
    snapshot.mockRestore();
    await Bun.sleep(0);
  }
});

test("an expired last-good row starts refreshing before Claude finishes despite a fresh aggregate", async () => {
  const multi = config(), start = Date.now();
  multi.providers.openrouter = { adapter: "openai-chat", authMode: "key", baseUrl: "https://openrouter.ai/api/v1", apiKey: "synthetic-key" } as never;
  let requests = 0;
  globalThis.fetch = (async () => ++requests === 2 ? new Response(null, { status: 503 })
    : Response.json({ data: { limit: 20, limit_remaining: 10 } })) as typeof fetch;
  setSystemTime(start);
  seedObservation(start);
  await fetchProviderQuotaReports(multi);
  setSystemTime(start + 29 * 60_000);
  const preserved = await fetchProviderQuotaReports(multi);
  expect(preserved.reports.find(row => row.provider === "openrouter")?.updatedAt).toBe(start);
  setSystemTime(start + 31 * 60_000);
  const started = Promise.withResolvers<void>(), finish = Promise.withResolvers<null>();
  setClaudeIdentityForTests(() => ({ key: ACCOUNT_A }), () => { started.resolve(); return finish.promise; });
  const pending = fetchProviderQuotaReports(multi);
  try {
    await started.promise;
    await Bun.sleep(0);
    expect(requests).toBe(3);
  } finally { finish.resolve(null); await pending; }
});

test("cache expiry during the Claude wait does not start a serial provider refresh", async () => {
  const multi = config(), start = Date.now();
  multi.providers.openrouter = { adapter: "openai-chat", authMode: "key", baseUrl: "https://openrouter.ai/api/v1", apiKey: "synthetic-key" } as never;
  const requests: number[] = [];
  globalThis.fetch = (async () => { requests.push(Date.now()); return Response.json({ data: { limit: 20, limit_remaining: 10 } }); }) as typeof fetch;
  setSystemTime(start);
  seedObservation(start);
  const other = (await fetchProviderQuotaReports(multi)).reports.find(row => row.provider === "openrouter");
  expect(other).toBeDefined();
  setSystemTime(start + 299_000);
  setClaudeIdentityForTests(() => ({ key: ACCOUNT_A }), async () => { setSystemTime(start + 314_000); return null; });
  const result = await fetchProviderQuotaReports(multi);
  expect(result.reports).toEqual([other!]);
  expect(requests).toEqual([start]);
});

test("an identity switch refreshes only the Claude row in a cached multi-provider response", async () => {
  let requests = 0;
  globalThis.fetch = (async () => { requests++; return Response.json({ data: { limit: 20, limit_remaining: 10 } }); }) as typeof fetch;
  const multi = config();
  multi.providers.openrouter = { adapter: "openai-chat", authMode: "key", baseUrl: "https://openrouter.ai/api/v1", apiKey: "synthetic-key" } as never;
  seedObservation(Date.now() - 60_000);
  const first = await fetchProviderQuotaReports(multi, true);
  const other = first.reports.find(row => row.provider === "openrouter");
  expect(other).toBeDefined();
  expect(requests).toBe(1);
  signedIn = ACCOUNT_B;
  const now = Date.now();
  saveClaudeUsageSnapshot(join(home, "claude-usage-admission.json"), { identity: ACCOUNT_B, checkedAt: now, quota: { weeklyPercent: 7, updatedAt: now } });
  await currentClaudeIdentityKey(true);
  const second = await fetchProviderQuotaReports(multi);
  expect(claudeRow(second)?.quota.weeklyPercent).toBe(7);
  expect(second.reports.find(row => row.provider === "openrouter")).toEqual(other);
  expect(requests).toBe(1);
});

test("passive and normal reports follow a recorded account switch without passive probes", async () => {
  let identityReads = 0;
  setClaudeIdentityForTests(() => { identityReads++; return signedIn ? { key: signedIn } : null; },
    async () => ({ weeklyPercent: 51, updatedAt: Date.now() }));
  seedObservation(Date.now() - 60_000);
  expect(claudeRow(await fetchProviderQuotaReports(config()))?.quota.weeklyPercent).toBe(51);
  signedIn = ACCOUNT_B;
  const now = Date.now();
  saveClaudeUsageSnapshot(join(home, "claude-usage-admission.json"), { identity: ACCOUNT_B, checkedAt: now, quota: { weeklyPercent: 7, updatedAt: now } });
  await currentClaudeIdentityKey(true);
  const before = identityReads;
  expect(claudeRow(await runPassiveRead(() => fetchProviderQuotaReports(config())))?.quota.weeklyPercent).toBe(7);
  expect(identityReads).toBe(before);
  expect(claudeRow(await fetchProviderQuotaReports(config()))?.quota.weeklyPercent).toBe(7);
  expect(claudeRow(await runPassiveRead(() => fetchProviderQuotaReports(config())))?.quota.weeklyPercent).toBe(7);
  expect(identityReads).toBe(before);
});

test("passive reports use a recorded observation even before the report cache is populated", async () => {
  let identityReads = 0;
  setClaudeIdentityForTests(() => { identityReads++; return { key: ACCOUNT_A }; });
  seedObservation(Date.now() - 60_000);
  await currentClaudeIdentityKey(true);
  expect(claudeRow(await runPassiveRead(() => fetchProviderQuotaReports(config(), true)))?.quota.weeklyPercent).toBe(51);
  expect(identityReads).toBe(1);
});

test.each(["updated", "empty", "missing"] as const)("passive and normal reports reflect a same-account %s snapshot", async kind => {
  const now = Date.now();
  seedObservation(now - 60_000);
  expect(claudeRow(await fetchProviderQuotaReports(config()))?.quota.weeklyPercent).toBe(51);
  saveClaudeUsageSnapshot(join(home, "claude-usage-admission.json"), {
    identity: ACCOUNT_A, checkedAt: now,
    ...(kind === "missing" ? {} : { quota: kind === "empty" ? { updatedAt: now } : { weeklyPercent: 23, updatedAt: now } }),
  });
  for (const read of [() => runPassiveRead(() => fetchProviderQuotaReports(config())), () => fetchProviderQuotaReports(config())]) {
    const row = claudeRow(await read());
    if (kind === "updated") { expect(row?.quota.weeklyPercent).toBe(23); expect(row?.updatedAt).toBe(now); }
    else expect(row).toBeUndefined();
  }
});

test("passive reconciliation preserves other held reports without probing", async () => {
  let requests = 0;
  globalThis.fetch = (async () => { requests++; return Response.json({ data: { limit: 20, limit_remaining: 10 } }); }) as typeof fetch;
  const multi = config();
  multi.providers.openrouter = { adapter: "openai-chat", authMode: "key", baseUrl: "https://openrouter.ai/api/v1", apiKey: "synthetic-key" } as never;
  seedObservation(Date.now() - 60_000);
  const first = await fetchProviderQuotaReports(multi, true);
  const other = first.reports.find(row => row.provider === "openrouter");
  expect(other).toBeDefined();
  signedIn = ACCOUNT_B;
  const now = Date.now();
  saveClaudeUsageSnapshot(join(home, "claude-usage-admission.json"), { identity: ACCOUNT_B, checkedAt: now, quota: { weeklyPercent: 7, updatedAt: now } });
  await currentClaudeIdentityKey(true);
  const held = await runPassiveRead(() => fetchProviderQuotaReports(multi, true));
  expect(claudeRow(held)?.quota.weeklyPercent).toBe(7);
  expect(held.reports.find(row => row.provider === "openrouter")).toEqual(other);
  expect(requests).toBe(1);
});
test("carries an inactive Fable row as display-only and rejects a malformed one like a routed row", async () => {
  const observedAt = Date.now() - 5 * 60_000;
  const resetAt = observedAt + 86_400_000;
  const write = (displayWindows: unknown) => writeFileSync(join(home, "claude-usage-admission.json"), JSON.stringify({
    identity: ACCOUNT_A,
    checkedAt: observedAt,
    quota: { weeklyPercent: 91, weeklyResetAt: resetAt, displayWindows, updatedAt: observedAt },
  }));
  write([{ label: "Fable", scope: "model", percent: 4, resetAt, weeklyAllowancePercent: 50 }]);
  await currentClaudeIdentityKey(true);
  const row = (await runPassiveRead(() => fetchProviderQuotaReports(config()))).reports.find(report => report.provider === "claude-cli");
  expect(row?.quota.displayWindows).toEqual([{ label: "Fable", scope: "model", percent: 4, resetAt, weeklyAllowancePercent: 50 }]);
  expect(row?.quota.customWindows).toBeUndefined();

  clearProviderQuotaCache();
  write([{ label: "Fable", percent: "4" }]);
  const rejected = (await fetchProviderQuotaReports(config(), true)).reports.find(report => report.provider === "claude-cli");
  expect(rejected).toBeUndefined();
});
test("rejects a snapshot whose weekly share is not a number in (0, 100]", async () => {
  const observedAt = Date.now() - 5 * 60_000;
  for (const weeklyAllowancePercent of ["<b>", 1e9, 0]) {
    clearProviderQuotaCache();
    writeFileSync(join(home, "claude-usage-admission.json"), JSON.stringify({
      identity: ACCOUNT_A,
      checkedAt: observedAt,
      quota: { weeklyPercent: 91, updatedAt: observedAt,
        displayWindows: [{ label: "Fable", scope: "model", percent: 4, weeklyAllowancePercent }] },
    }));
    const row = (await fetchProviderQuotaReports(config(), true)).reports.find(report => report.provider === "claude-cli");
    expect(row).toBeUndefined();
  }
});
