import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { readQuotaPool } from "../../src/quota-pool/assemble";
import { ensureQuotaPoolIdentity, resetQuotaPoolIdentityMemoForTests } from "../../src/quota-pool/identity";
import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { PassThrough, Readable, Writable } from "node:stream";
import { probeClaudeCliUsage, readClaudeCliIdentity } from "../../src/adapters/claude-cli/usage-probe";
import { buildChildEnv, createClaudeCliAdapter } from "../../src/adapters/claude-cli/adapter";
import { clearCodingAgentBinaryCache, resolveCodingAgentBinary } from "../../src/adapters/coding-agent/profile";
import { CLAUDE_CLI_PROFILE } from "../../src/adapters/claude-cli/profiles";
import {
  checkClaudeUsageAdmission,
  currentClaudeIdentityKey,
  setClaudeIdentityForTests,
  formatClaudeReset,
  parseClaudeReset,
  recordClaudeUsageRefusal,
  setClaudeUsagePreflightForTests,
} from "../../src/adapters/claude-cli/usage-admission";
import { getAdapterDefinition } from "../../src/adapters/registry";
import { getConfigDir } from "../../src/config/paths";
import { claudeUsageReportQuota } from "../../src/adapters/claude-cli/usage-report";
import { handleResponses } from "../../src/server/responses";
import type { AdapterEvent, OcxConfig, OcxParsedRequest, OcxProviderConfig } from "../../src/types";
import { acquireOwnedSpendHome } from "../helpers/owned-spend-home";
import { createTestTranslatorBudget } from "../helpers/translator-budget";

describe("isolated Claude CLI quota", () => {
  function fake(output: string | null, commands = ["usage"], code = 0, builtin: boolean | "omit" = true) {
    const writes: string[] = [];
    let executable = "", cwd = "", killed = false, args: string[] = [], isolated = false;
    return {
      timeoutMs: output === null ? 20 : 2000,
      spawn(binary: string, argv: string[], opts: SpawnOptions) {
        executable = binary;
        args = argv;
        cwd = String(opts.cwd);
        isolated = opts.shell === false && existsSync(cwd) && cwd !== process.cwd()
          && JSON.stringify(opts.stdio) === '["pipe","pipe","ignore"]'
          && opts.env?.DISABLE_TELEMETRY === "1" && !Object.keys(opts.env).some(k => k.startsWith("ANTHROPIC_"));
        const stdout = new PassThrough(), stdin = new PassThrough();
        const child = Object.assign(new EventEmitter(), { stdin, stdout, kill() { killed = true; } });
        stdin.on("data", chunk => {
          writes.push(chunk.toString());
          if (writes.length === 1) queueMicrotask(() => stdout.write(JSON.stringify({ type: "control_response",
            response: { request_id: "usage", subtype: "success", response: { commands: commands.map(name => builtin === "omit" ? { name } : { name, builtin }) } } }) + "\n"));
        });
        stdin.on("end", () => {
          if (output === null) return;
          stdout.write(output.slice(0, 8));
          stdout.end(output.slice(8));
          stdout.on("end", () => child.emit("close", code));
        });
        return child as unknown as ChildProcess;
      },
      state: () => ({ executable, args, writes, killed, isolated, removed: !!cwd && !existsSync(cwd) }),
    };
  }
  const status = { loggedIn: true, authMethod: "claude.ai", configDirectory: "profile-A", email: "one@example.test", orgId: "org-A" };
  const session = { kind: "session", percent: 32, resets_at: "2030-01-01T00:00:00Z", is_active: false };
  const report = (limits: unknown[]) => JSON.stringify({ type: "assistant", usage_report: { rate_limits: { limits,
    extra_usage: { is_enabled: true, monthly_limit: 20, used_credits: 20, utilization: 90 } } } });

  test.skipIf(process.platform !== "win32")("quota checks accept npm dispatchers but reject PowerShell hops", async () => {
    const dir = mkdtempSync(join(tmpdir(), "quota shim "));
    const shim = join(dir, "claude.cmd");
    clearCodingAgentBinaryCache();
    try {
      writeFileSync(shim, '@node "%~dp0\\node_modules\\synthetic\\cli.js" %*');
      const auth = { ...fake(JSON.stringify(status)), binary: shim };
      const usage = { ...fake(report([session])), binary: shim };
      expect(await readClaudeCliIdentity(auth)).not.toBeNull();
      expect((await probeClaudeCliUsage(usage))?.fiveHourPercent).toBe(32);
      for (const cli of [auth, usage]) {
        expect(cli.state().isolated).toBe(true);
        expect(cli.state().args.slice(0, 3)).toEqual(["/d", "/s", "/c"]);
        expect(cli.state().args[3]).toContain("--setting-sources");
      }
      writeFileSync(shim, '@powershell.exe -File synthetic.ps1 %*');
      const unsafe = { ...fake(JSON.stringify(status)), binary: shim };
      expect(await readClaudeCliIdentity(unsafe)).toBeNull();
      expect(await probeClaudeCliUsage(unsafe)).toBeNull();
      expect(unsafe.state().executable).toBe("");
    } finally {
      clearCodingAgentBinaryCache();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test.skipIf(process.platform !== "win32")("dispatcher timeout stops the synthetic descendant", async () => {
    const dir = mkdtempSync(join(tmpdir(), "quota timeout "));
    const binary = join(dir, "synthetic.cmd"), pulse = join(dir, "pulse");
    clearCodingAgentBinaryCache();
    try {
      writeFileSync(binary, `@"${process.execPath}" "%~dp0child.cjs" %*`);
      writeFileSync(join(dir, "child.cjs"), `
        setInterval(() => require('fs').appendFileSync(__dirname + '/pulse', '.'), 40);
        setTimeout(() => process.exit(), 8000);
      `);
      expect(await readClaudeCliIdentity({ binary, spawn, timeoutMs: 1500 })).toBeNull();
      const before = readFileSync(pulse, "utf8");
      expect(before.length).toBeGreaterThan(0);
      await Bun.sleep(350);
      expect(readFileSync(pulse, "utf8")).toBe(before);
    } finally {
      clearCodingAgentBinaryCache();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 10000);

  test("both checks use the inference executable despite a probe override", async () => {
    const previous = process.env.OCX_CLAUDE_BIN;
    clearCodingAgentBinaryCache();
    try {
      process.env.OCX_CLAUDE_BIN = "other-cli";
      const inference = resolveCodingAgentBinary(CLAUDE_CLI_PROFILE, () => "synthetic-claude");
      const auth = fake(JSON.stringify(status)), usage = fake(report([session]));
      await readClaudeCliIdentity(auth);
      await probeClaudeCliUsage(usage);
      expect([auth.state().executable, usage.state().executable]).toEqual([inference, inference]);
    } finally {
      clearCodingAgentBinaryCache();
      if (previous === undefined) delete process.env.OCX_CLAUDE_BIN;
      else process.env.OCX_CLAUDE_BIN = previous;
    }
  });

  test.each([false, true])("legacy UUID refusal survives upgrade without importing measurements (usage: %s)", async available => {
    const dir = mkdtempSync(join(tmpdir(), "quota-upgrade-"));
    const statePath = join(dir, "snapshot.json"), accountUuid = "12345678-1234-4123-8123-123456789abc";
    const identity = createHash("sha256").update(accountUuid).digest("hex");
    let now = Date.now();
    const refusalUntil = now + 120_000;
    try {
      writeFileSync(statePath, JSON.stringify({ identity, checkedAt: now, refusalUntil,
        quota: { updatedAt: now, weeklyPercent: 99 } }));
      const check = (fields: object, forceRefresh = false) => checkClaudeUsageAdmission("", {
        statePath, forceRefresh, now: () => now,
        identity: () => readClaudeCliIdentity(fake(JSON.stringify({ ...status, ...fields }))),
        probe: async () => available ? { updatedAt: now, weeklyPercent: 1 } : null,
      });
      const blocked = { state: "exhausted", resetAt: refusalUntil };
      expect(await check({ accountUuid })).toMatchObject(blocked);
      expect(await check({ accountUuid }, true)).toMatchObject(blocked);
      expect(JSON.parse(readFileSync(statePath, "utf8")).quota?.weeklyPercent).toBe(available ? 1 : undefined);
      const normal = available ? "available" : "unknown";
      expect((await check({ accountUuid: accountUuid.replace("abc", "def") })).state).toBe(normal);
      expect(await check({ accountUuid })).toMatchObject(blocked);
      now = refusalUntil;
      expect((await check({ accountUuid })).state).toBe(normal);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("only subscription status yields an opaque key isolated by account, organization and profile", async () => {
    const cli = fake(JSON.stringify(status, null, 2));
    const first = await readClaudeCliIdentity(cli);
    expect(cli.state()).toMatchObject({ args: expect.arrayContaining(["auth", "status", "--setting-sources"]), writes: [], isolated: true, removed: true });
    expect(first).toEqual({ key: expect.stringMatching(/^[0-9a-f]{64}$/) });
    for (const change of [{ email: "two@example.test" }, { orgId: "org-B" }, { configDirectory: "profile-B" }]) {
      const other = await readClaudeCliIdentity(fake(JSON.stringify({ ...status, ...change })));
      expect(other).not.toBeNull();
      expect(other).not.toEqual(first);
    }
    for (const change of [{ loggedIn: false }, { authMethod: "api_key" }, { email: "" }]) {
      expect(await readClaudeCliIdentity(fake(JSON.stringify({ ...status, ...change })))).toBeNull();
    }
    expect(await readClaudeCliIdentity(fake(JSON.stringify(status), [], 1))).toBeNull();
    expect(await readClaudeCliIdentity(fake("private diagnostic"))).toBeNull();
  });

  test("only /usage, including non-indicator windows, no arbitrary labels or credits", async () => {
    const cli = fake(report([session, { ...session, kind: "weekly_all", percent: 80, resets_at: null, is_active: true },
      { ...session, kind: "weekly_scoped", percent: 100, scope: { model: { display_name: "Claude Opus 4" } } },
      { ...session, kind: "weekly_scoped", scope: { surface: { display_name: "private" } } }]));
    const quota = await probeClaudeCliUsage(cli);
    const { args, writes, isolated, removed } = cli.state();
    expect(isolated && removed).toBe(true);
    expect(args).toEqual(expect.arrayContaining(["--no-session-persistence", "--strict-mcp-config", "--tools", "--setting-sources", "stream-json"]));
    expect(writes.map(line => JSON.parse(line))).toMatchObject([{ request: { subtype: "initialize" } }, { message: { content: "/usage" } }]);
    const resetAt = Date.parse(session.resets_at);
    expect(quota).toEqual({ updatedAt: expect.any(Number), fiveHourPercent: 32, fiveHourResetAt: resetAt, weeklyPercent: 80,
      customWindows: [{ label: "Opus", scope: "model", percent: 100, resetAt }], claudeExtraUsage: "exhausted" });
  });

  test("usage without affirmative builtin ownership receives no user input", async () => {
    for (const marker of [false, "omit"] as const) {
      const replacement = fake(report([session]), ["usage"], 0, marker);
      expect(await probeClaudeCliUsage(replacement)).toBeNull();
      expect(replacement.state().writes).toHaveLength(1);
    }
    expect(await probeClaudeCliUsage(fake(report([session]), ["usage"], 0, true))).toMatchObject({ fiveHourPercent: 32 });
  });

  test("unsupported CLI receives no user input; errors, malformed and oversized output and hangs are unknown", async () => {
    const old = fake(report([session]), []);
    expect(await probeClaudeCliUsage(old)).toBeNull();
    expect(old.state().writes).toHaveLength(1);
    expect(await probeClaudeCliUsage(fake(report([])))).toMatchObject({ monthlyPercent: 100, claudeExtraUsage: "exhausted" });
    for (const output of ["private log", '{"type":"assistant","message":{"content":"0%"}}',
      '{"type":"assistant","usage_report":{"rate_limits":{"limits":[]}}}',
      report([{ ...session, percent: null }]), report([{ ...session, percent: 101 }]), report([{ ...session, resets_at: "bad" }]),
      report([session]) + '\n{"type":"result","is_error":true}']) expect(await probeClaudeCliUsage(fake(output))).toBeNull();
    for (const output of [null, "x".repeat(600_000)]) {
      const cli = fake(output);
      expect(await probeClaudeCliUsage(cli)).toBeNull();
      expect(cli.state()).toMatchObject({ killed: true, removed: true });
    }
  });
});

const identity = () => ({ key: "test-identity", access: "test-access" });
const freshQuota = { updatedAt: Date.now(), fiveHourPercent: 10, fiveHourResetAt: Date.now() + 3_600_000, weeklyPercent: 10, weeklyResetAt: Date.now() + 86_400_000 };
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const tempState = () => {
  const dir = mkdtempSync(join(tmpdir(), "ocx-claude-admission-"));
  dirs.push(dir);
  return join(dir, "claude-usage-admission.json");
};
test("observed A-B-A change prevents stale probe joins and publication", async () => {
  const statePath = tempState();
  const started = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  let key = "a".repeat(64), probes = 0;
  setClaudeIdentityForTests(() => ({ key }), async () => {
    if (++probes > 1) return freshQuota;
    started.resolve();
    await release.promise;
    return { ...freshQuota, fiveHourPercent: 100 };
  });
  try {
    const old = checkClaudeUsageAdmission("", { statePath });
    await started.promise;
    key = "b".repeat(64);
    expect(await currentClaudeIdentityKey(true)).toBe(key);
    key = "a".repeat(64);
    expect(await currentClaudeIdentityKey(true)).toBe(key);
    const returning = checkClaudeUsageAdmission("", { statePath });
    await Bun.sleep(0);
    release.resolve();
    expect((await old).state).toBe("unknown");
    expect((await returning).state).toBe("available");
    expect((await checkClaudeUsageAdmission("", { statePath })).state).toBe("available");
    expect(probes).toBe(2);
    expect(JSON.parse(readFileSync(statePath, "utf8")).quota.fiveHourPercent).toBe(10);
  } finally {
    release.resolve();
    setClaudeIdentityForTests();
  }
});

test("mixed model and surface exhaustion does not gate CLI Opus", async () => {
  const probe = async () => claudeUsageReportQuota({ rate_limits: { limits: [
    { kind: "session", percent: 20, resets_at: null },
    { kind: "weekly_scoped", percent: 100, resets_at: null,
      scope: { model: { display_name: "Opus" }, surface: { display_name: "Other" } } },
  ] } });
  expect((await checkClaudeUsageAdmission("claude-opus", { identity, probe, statePath: tempState() })).state).toBe("available");
});

test("negative CLI credit meters cannot publish zero usage", () => {
  for (const extra of [{ utilization: -1, monthly_limit: null, used_credits: null },
    { utilization: null, monthly_limit: 100, used_credits: -1 }]) {
    expect(claudeUsageReportQuota({ rate_limits: { limits: [], extra_usage: { is_enabled: true, ...extra } } })).toBeNull();
  }
});

test.each([20, 100])("unknown family ignores Haiku-only meter at %i percent", async percent => {
  const probe = async () => claudeUsageReportQuota({ rate_limits: { limits: [
    { kind: "weekly_scoped", percent, resets_at: null, is_active: true, scope: { model: { display_name: "Haiku" } } },
  ] } });
  const deps = { identity, probe, statePath: tempState() };
  expect((await checkClaudeUsageAdmission("claude-future", deps)).state).toBe("unknown");
  expect((await checkClaudeUsageAdmission("haiku", deps)).state).toBe(percent === 100 ? "exhausted" : "available");
});

test("Haiku weekly exhaustion only blocks Haiku despite a partial session", async () => {
  const row = { resets_at: null, severity: "normal", is_active: false, group: "plan" };
  const probe = async () => claudeUsageReportQuota({ rate_limits: { limits: [
    { ...row, kind: "session", percent: 20, is_active: true },
    { ...row, kind: "weekly_scoped", percent: 100, scope: { model: { display_name: "Claude Haiku 4.5" } } },
  ] } });
  const deps = { identity, probe, statePath: tempState() };
  expect((await checkClaudeUsageAdmission("claude-future", deps)).state).toBe("available");
  expect((await checkClaudeUsageAdmission("claude-haiku-4-5", deps)).state).toBe("exhausted");
  expect((await checkClaudeUsageAdmission("claude-sonnet-4-5", deps)).state).toBe("available");
});

for (const failed of [false, true]) {
  test(`account refusal survives ${failed ? "failed" : "successful"} refresh for another account`, async () => {
    const statePath = tempState(), disk = tempState();
    let now = Date.now();
    const resetAt = now + 120_000;
    const a = { statePath, now: () => now, identity: () => ({ key: "a".repeat(64) }), probe: async () => freshQuota };
    await recordClaudeUsageRefusal("", a, resetAt);
    const b = { ...a, identity: () => ({ key: "b".repeat(64) }), forceRefresh: true, probe: async () => failed ? null : freshQuota };
    expect((await checkClaudeUsageAdmission("", b)).state).toBe(failed ? "unknown" : "available");
    writeFileSync(disk, readFileSync(statePath));
    rmSync(statePath);
    for (const path of [statePath, disk]) {
      expect(await checkClaudeUsageAdmission("", { ...a, statePath: path })).toMatchObject({ state: "exhausted", resetAt });
    }
    now = resetAt;
    expect((await checkClaudeUsageAdmission("", a)).state).toBe("available");
  });
}

const seed = (quota: unknown, now: number) => {
  const statePath = tempState();
  writeFileSync(statePath, JSON.stringify({ identity: "test-identity", checkedAt: now - 10_000, quota }));
  return statePath;
};

describe("Claude usage admission cache", () => {
  test("overlapping forced refreshes cannot starve a launch with a live cooldown", async () => {
    const statePath = tempState(), key = "a".repeat(64), resetAt = Date.now() + 60_000;
    writeFileSync(statePath, JSON.stringify({ identity: key, checkedAt: Date.now(), refusalUntil: resetAt }));
    const probe = Promise.withResolvers<null>();
    let gate = Promise.withResolvers<void>();
    const refreshes = [];
    setClaudeIdentityForTests(async () => { await gate.promise; return { key }; }, () => probe.promise);
    const launch = checkClaudeUsageAdmission("", { statePath });
    try {
      for (let i = 0; i < 5; i++) {
        await Bun.sleep(0);
        const previous = gate;
        gate = Promise.withResolvers<void>();
        refreshes.push(checkClaudeUsageAdmission("", { statePath, dashboard: true, forceRefresh: true }));
        previous.resolve();
      }
      expect(await Promise.race([launch, Bun.sleep(250)])).toMatchObject({ state: "exhausted", resetAt });
    } finally {
      gate.resolve();
      probe.resolve(null);
      await Promise.all([launch, ...refreshes]);
      setClaudeIdentityForTests();
    }
  });

  test("failed writes cannot hide a returning account's cooldown behind fresh disk usage", async () => {
    const statePath = tempState(), key = "a".repeat(64);
    let now = Date.now();
    const resetAt = now + 10_000;
    const a = { statePath, now: () => now, identity: () => ({ key }), probe: async () => freshQuota };
    expect((await checkClaudeUsageAdmission("", a)).state).toBe("available");
    mkdirSync(`${statePath}.${process.pid}.tmp`);
    await recordClaudeUsageRefusal("", a, resetAt);
    const b = { ...a, identity: () => ({ key: "b".repeat(64) }), dashboard: true, forceRefresh: true };
    expect((await checkClaudeUsageAdmission("", b)).state).toBe("available");
    for (now of [now + 1, resetAt - 1]) {
      expect(await checkClaudeUsageAdmission("", a)).toMatchObject({ state: "exhausted", resetAt });
    }
    now = resetAt;
    expect((await checkClaudeUsageAdmission("", a)).state).toBe("available");
  });

  test("concurrent launches share the pending login check instead of inheriting A's refusal", async () => {
    const statePath = tempState(), key = "a".repeat(64);
    writeFileSync(statePath, JSON.stringify({ identity: key, checkedAt: Date.now(), refusalUntil: Date.now() + 60_000 }));
    const next = Promise.withResolvers<{ key: string }>();
    let reads = 0;
    setClaudeIdentityForTests(() => ++reads === 1 ? { key } : next.promise, async () => freshQuota);
    try {
      expect(await currentClaudeIdentityKey()).toBe(key);
      const launch = () => checkClaudeUsageAdmission("claude-sonnet", { statePath });
      const checks = Promise.all([launch(), launch()]);
      await Bun.sleep(0);
      next.resolve({ key: "b".repeat(64) });
      expect((await checks).map(result => result.state)).toEqual(["available", "available"]);
      expect(reads).toBe(3); // A, shared B confirmation, B after the shared probe.
    } finally { setClaudeIdentityForTests(); }
  });

  test("a cached login cannot authorize a new measurement after a switch", async () => {
    const statePath = tempState();
    let account = "account-a";
    const trace: string[] = [];
    setClaudeIdentityForTests(fresh => {
      trace.push(`${fresh ? "fresh" : "initial"}:${account}`);
      return { key: account };
    }, async () => {
      trace.push("probe");
      // The CLI measures B, then the operator switches back before the post-check.
      account = "account-a";
      return { ...freshQuota, weeklyPercent: 100, weeklyResetAt: Date.now() + 3_600_000 };
    });
    try {
      expect(await currentClaudeIdentityKey()).toBe("account-a");
      account = "account-b";
      expect((await checkClaudeUsageAdmission("claude-sonnet", { statePath })).state).toBe("unknown");
      expect(trace).toEqual(["initial:account-a", "fresh:account-b", "probe", "fresh:account-a"]);
      expect(existsSync(statePath)).toBe(false);
    } finally { setClaudeIdentityForTests(); }
  });

  for (const boundary of ["reset", "TTL"]) {
    test(`fresh login crossing the measurement ${boundary} rechecks exhaustion`, async () => {
      const statePath = tempState(), key = "b".repeat(64), checkedAt = Date.now();
      const expiry = checkedAt + (boundary === "reset" ? 10_000 : 60_000);
      const weeklyResetAt = boundary === "reset" ? expiry : checkedAt + 120_000;
      writeFileSync(statePath, JSON.stringify({ identity: key, checkedAt, quota: { ...freshQuota, weeklyPercent: 100, weeklyResetAt } }));
      let now = expiry - 1, probes = 0;
      setClaudeIdentityForTests(async () => { now = expiry; return { key }; }, async () => { probes++; return freshQuota; });
      try {
        const result = await checkClaudeUsageAdmission("claude-sonnet", { statePath, now: () => now });
        expect(result.state).toBe("available");
        expect(probes).toBe(1);
      } finally { setClaudeIdentityForTests(); }
    });
  }

  test("an expired window scoped to another model family does not force a re-read", async () => {
    const now = Date.now();
    const statePath = seed({ ...freshQuota, customWindows: [{ label: "Opus", percent: 100, resetAt: now - 1000, scope: "model" }] }, now);
    let probes = 0;
    const probe = async () => { probes++; return freshQuota; };
    expect((await checkClaudeUsageAdmission("claude-sonnet-5-5", { now: () => now, identity, probe, statePath })).state).toBe("available");
    expect(probes).toBe(0);
    expect((await checkClaudeUsageAdmission("claude-opus-5-5", { now: () => now, identity, probe, statePath })).state).toBe("available");
    expect(probes).toBe(1);
  });

  test("a cached window above 100% whose reset passed is re-read like one at exactly 100%", async () => {
    const now = Date.now();
    const statePath = seed({ ...freshQuota, fiveHourPercent: 104, fiveHourResetAt: now - 1000 }, now);
    let probes = 0;
    const status = await checkClaudeUsageAdmission("claude-sonnet-5-5", { now: () => now, identity, probe: async () => { probes++; return freshQuota; }, statePath });
    expect(status.state).toBe("available");
    expect(probes).toBe(1);
  });

  test("three checks share a fresh reading that still reports a past reset", async () => {
    const now = Date.UTC(2026, 9, 8, 12, 0);
    const weeklyResetAt = now + 86_400_000;
    const quota = { updatedAt: now, fiveHourPercent: 100, fiveHourResetAt: now - 1000, weeklyPercent: 100, weeklyResetAt };
    const statePath = tempState();
    let probes = 0;
    const probe = async () => { probes++; return quota; };
    for (const elapsed of [0, 1000, 2000]) {
      const status = await checkClaudeUsageAdmission("claude-sonnet-5-5", { now: () => now + elapsed, identity, probe, statePath });
      expect(status).toMatchObject({ state: "exhausted", resetAt: weeklyResetAt });
    }
    expect(probes).toBe(1);
  });

  test("a reset during post-probe login confirmation triggers a new measurement", async () => {
    const statePath = tempState(), reset = Date.now() + 1000;
    let now = reset - 1, probes = 0;
    const check = () => checkClaudeUsageAdmission("claude-sonnet", {
      statePath, now: () => now,
      identity: fresh => { if (fresh) now = reset; return { key: "a".repeat(64) }; },
      probe: async () => ++probes === 1
        ? { updatedAt: now, weeklyPercent: 100, weeklyResetAt: reset }
        : { updatedAt: now, weeklyPercent: 12 },
    });
    expect((await check()).state).toBe("unknown");
    expect((await check()).state).toBe("available");
    expect(probes).toBe(2);
  });

  test("a reset after the cached check triggers exactly one early refresh", async () => {
    const resetAt = Date.UTC(2026, 9, 8, 12, 0);
    const weeklyResetAt = resetAt + 86_400_000;
    const quota = { updatedAt: resetAt - 11_000, fiveHourPercent: 100, fiveHourResetAt: resetAt, weeklyPercent: 100, weeklyResetAt };
    const statePath = seed(quota, resetAt - 1000);
    let probes = 0;
    const probe = async () => { probes++; return { ...quota, updatedAt: resetAt }; };
    const checkAt = (now: number) => checkClaudeUsageAdmission("claude-sonnet-5-5", { now: () => now, identity, probe, statePath });
    expect(await checkAt(resetAt - 1)).toMatchObject({ state: "exhausted", checkedAt: quota.updatedAt, resetAt: weeklyResetAt });
    expect(probes).toBe(0);
    expect(await checkAt(resetAt)).toMatchObject({ state: "exhausted", checkedAt: resetAt, resetAt: weeklyResetAt });
    expect(probes).toBe(1);
    expect((await checkAt(resetAt + 1000)).checkedAt).toBe(resetAt);
    expect(probes).toBe(1);
  });

  test("the exhausted message names the reset in the host time zone, not a fixed one", async () => {
    const now = Date.now();
    const resetAt = now + 2 * 3_600_000;
    const statePath = seed({ ...freshQuota, weeklyPercent: 100, weeklyResetAt: resetAt }, now);
    const status = await checkClaudeUsageAdmission("claude-sonnet-5-5", { now: () => now, identity, probe: async () => null, statePath });
    expect(status.state).toBe("exhausted");
    expect(status.resetAt).toBe(resetAt);
    expect(status.message).toContain(`paused until ${formatClaudeReset(resetAt)},`);
    expect(status.message).not.toContain("America/New_York");
    // ICU versions differ in spacing (a narrow no-break space before "PM") and in joining the date
    // and time with "at": compare the words.
    const utc = formatClaudeReset(Date.UTC(2026, 9, 8, 15, 30), "UTC").replace(/[\s,]+/g, " ").trim();
    expect(utc).toMatch(/^Oct 8 (at )?3:30 PM (UTC|GMT)$/);
  });

  test("the cache lives under OPENCODEX_HOME and stores no token", async () => {
    // A home this case creates, so cleanup never removes a path inside a home it did not create.
    const previousHome = process.env.OPENCODEX_HOME;
    const home = mkdtempSync(join(tmpdir(), "ocx-claude-admission-home-"));
    dirs.push(home);
    process.env.OPENCODEX_HOME = home;
    try {
      const statePath = join(getConfigDir(), "claude-usage-admission.json");
      expect(existsSync(statePath)).toBe(false);
      const status = await checkClaudeUsageAdmission("claude-sonnet-5-5", { identity, probe: async () => freshQuota });
      expect(status.state).toBe("available");
      expect(existsSync(join(home, "claude-usage-admission.json"))).toBe(true);
      const saved = readFileSync(statePath, "utf8");
      expect(saved).toContain("test-identity");
      expect(saved).not.toContain("test-access");
    } finally {
      if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
      else process.env.OPENCODEX_HOME = previousHome;
    }
  });

  test("a throwing identity or probe fails open as unknown", async () => {
    const statePath = tempState();
    const broken = await checkClaudeUsageAdmission("claude-sonnet-5-5", { identity: () => { throw new TypeError("bad credential"); }, statePath });
    expect(broken.state).toBe("unknown");
    const rejected = await checkClaudeUsageAdmission("claude-sonnet-5-5", { identity: async () => { throw new TypeError("bad credential"); }, statePath });
    expect(rejected.state).toBe("unknown");
    const unreachable = await checkClaudeUsageAdmission("claude-sonnet-5-5", { identity, probe: async () => { throw new Error("offline"); }, statePath });
    expect(unreachable.state).toBe("unknown");
  });

  test("a test process never reads the real Claude sign-in or probes with it", async () => {
    let probes = 0;
    const status = await checkClaudeUsageAdmission("claude-sonnet-5-5", { probe: async () => { probes++; return freshQuota; }, statePath: tempState() });
    expect(status.state).toBe("unknown");
    expect(probes).toBe(0);
  });

  test("a refusal the CLI reports while a probe is in flight survives the probe's write", async () => {
    const now = Date.UTC(2026, 9, 8, 12, 0);
    const statePath = tempState();
    // The refusal lands in the last await before the probe commits: its account re-check.
    let recorded = false;
    const racing = async (fresh?: boolean) => {
      if (fresh && !recorded) {
        recorded = true;
        await recordClaudeUsageRefusal("You've hit your limit · resets 3pm (UTC)", { now: () => now, identity, statePath });
      }
      return identity();
    };
    const status = await checkClaudeUsageAdmission("claude-sonnet-5-5", { now: () => now, identity: racing, probe: async () => freshQuota, statePath });
    expect(recorded).toBe(true);
    expect(status).toMatchObject({ state: "exhausted", resetAt: Date.UTC(2026, 9, 8, 15, 0) });
    expect(JSON.parse(readFileSync(statePath, "utf8")).refusalUntil).toBe(Date.UTC(2026, 9, 8, 15, 0));
  });

  test("an account switch during a probe neither persists nor applies the old account's answer", async () => {
    const now = Date.now();
    const statePath = tempState();
    const exhausted = { ...freshQuota, weeklyPercent: 100, weeklyResetAt: now + 3_600_000 };
    const switching = (fresh?: boolean) => fresh ? { key: "account-b" } : { key: "account-a" };
    const status = await checkClaudeUsageAdmission("claude-sonnet-5-5", { now: () => now, identity: switching, probe: async () => exhausted, statePath });
    expect(status.state).toBe("unknown");
    expect(existsSync(statePath)).toBe(false);
  });
});

describe("Claude paid usage", () => {
  function parsedQuota(extra: unknown, now: number) {
    return claudeUsageReportQuota({ rate_limits: {
      limits: [{ kind: "weekly_all", percent: 100, resets_at: new Date(now + 86_400_000).toISOString(), is_active: false }],
      extra_usage: extra,
    } });
  }

  test("stale subscription exhaustion is rechecked before its future reset", async () => {
    const now = Date.now();
    const statePath = seed({ ...freshQuota, weeklyPercent: 100 }, now - 120_000);
    let probes = 0;
    const status = await checkClaudeUsageAdmission("claude-opus-5-5", {
      now: () => now, identity, statePath,
      probe: async () => { probes++; return parsedQuota({ is_enabled: true, utilization: 12 }, now); },
    });
    expect(probes).toBe(1);
    // Enabled extra usage is not proof of wallet funds: the official CLI decides.
    expect(status.state).toBe("unknown");
    expect(JSON.parse(readFileSync(statePath, "utf8")).quota.claudeExtraUsage).toBe("enabled");
    const again = await checkClaudeUsageAdmission("claude-opus-5-5", {
      now: () => now + 1000, identity, statePath,
      probe: async () => { probes++; return null; },
    });
    expect(again.state).toBe("unknown");
    expect(probes).toBe(1);
  });

  const paidUsageCases = [
    [undefined, undefined, "exhausted"],
    [null, undefined, "exhausted"],
    [{ is_enabled: "true" }, undefined, "exhausted"],
    [{ is_enabled: false, utilization: 100 }, "disabled", "exhausted"],
    [{ is_enabled: true, utilization: 100, monthly_limit: 1000, used_credits: 200 }, "exhausted", "exhausted"],
    [{ is_enabled: true, monthly_limit: "0" }, "exhausted", "exhausted"],
    [{ is_enabled: true, utilization: 30, monthly_limit: 1000, used_credits: 1000 }, "exhausted", "exhausted"],
    [{ is_enabled: true, utilization: "30", monthly_limit: "1000", used_credits: "1100" }, "exhausted", "exhausted"],
    [{ is_enabled: true, monthly_limit: "1000", used_credits: "999" }, "enabled", "unknown"],
    [{ is_enabled: true, monthly_limit: "invalid", used_credits: 1100 }, "enabled", "unknown"],
  ] as const;
  for (const [extra, paidState, admissionState] of paidUsageCases) {
    test(`classifies ${JSON.stringify(extra)} as ${paidState} with exhausted-plan admission ${admissionState}`, async () => {
      const now = Date.now();
      const statePath = tempState();
      const status = await checkClaudeUsageAdmission("claude-opus-5-5", {
        now: () => now, identity, statePath, probe: async () => parsedQuota(extra, now),
      });
      expect(JSON.parse(readFileSync(statePath, "utf8")).quota.claudeExtraUsage).toBe(paidState);
      expect(status.state).toBe(admissionState);
    });
  }

  test("a null paid-usage cap leaves wallet enforcement to the official CLI", async () => {
    const now = Date.now();
    const quota = await parsedQuota({ is_enabled: true, monthly_limit: null, utilization: null }, now);
    expect((await checkClaudeUsageAdmission("claude-opus-5-5", { now: () => now, identity,
      statePath: tempState(), probe: async () => quota })).state).toBe("unknown");
  });

  test("included quota becoming available returns to ordinary admission even while extra usage remains enabled", async () => {
    const now = Date.now();
    const paid = await parsedQuota({ is_enabled: true, utilization: 12 }, now);
    const statePath = seed(paid, now - 120_000);
    expect((await checkClaudeUsageAdmission("claude-opus-5-5", { now: () => now, identity,
      statePath, probe: async () => ({ ...paid!, weeklyPercent: 0 }) })).state).toBe("available");
    expect(JSON.parse(readFileSync(statePath, "utf8")).quota.weeklyPercent).toBe(0);
  });

  test("an exhausted paid cap does not block remaining included usage", async () => {
    const now = Date.now();
    const paid = await parsedQuota({ is_enabled: true, utilization: 100 }, now);
    expect((await checkClaudeUsageAdmission("claude-opus-5-5", { now: () => now, identity,
      statePath: tempState(), probe: async () => ({ ...paid!, weeklyPercent: 10 }) })).state).toBe("available");
  });

  test("paid usage cannot erase a real CLI refusal racing its probe", async () => {
    const now = Date.UTC(2026, 9, 8, 12, 0);
    const statePath = tempState();
    let recorded = false;
    const racing = async (fresh?: boolean) => {
      if (fresh && !recorded) {
        recorded = true;
        await recordClaudeUsageRefusal("You've hit your limit · resets 3pm (UTC)", { now: () => now, identity, statePath });
      }
      return identity();
    };
    const quota = await parsedQuota({ is_enabled: true, utilization: 12 }, now);
    const status = await checkClaudeUsageAdmission("claude-opus-5-5", { now: () => now, identity: racing,
      statePath, probe: async () => quota });
    expect(status).toMatchObject({ state: "exhausted", resetAt: Date.UTC(2026, 9, 8, 15, 0) });
  });

  test("paid usage from an account switched during the probe is discarded", async () => {
    const now = Date.now(), statePath = tempState();
    const quota = await parsedQuota({ is_enabled: true, utilization: 12 }, now);
    const switching = (fresh?: boolean) => fresh ? { key: "account-b" } : identity();
    expect((await checkClaudeUsageAdmission("claude-opus-5-5", { now: () => now, identity: switching,
      statePath, probe: async () => quota })).state).toBe("unknown");
    expect(existsSync(statePath)).toBe(false);
  });
});

describe("Claude-reported limits", () => {
  test("a parsed CLI reset pauses later launches until that time", async () => {
    const now = Date.UTC(2026, 9, 8, 12, 0);
    const statePath = tempState();
    expect(parseClaudeReset("Claude AI usage limit reached", now)).toBeUndefined();
    expect(parseClaudeReset("You've hit your limit · resets 3:30pm (UTC)", now)).toBe(Date.UTC(2026, 9, 8, 15, 30));
    expect(parseClaudeReset("You've hit your limit · resets 9am (Asia/Seoul)", now)).toBe(Date.UTC(2026, 9, 9, 0, 0));
    expect(parseClaudeReset("You've hit your limit · resets 3pm (Not/AZone)", now)).toBeUndefined();
    await recordClaudeUsageRefusal("Request failed: network error", { now: () => now, identity, statePath });
    expect(existsSync(statePath)).toBe(false);
    await recordClaudeUsageRefusal("You've hit your limit · resets 3pm (UTC)", { now: () => now, identity, statePath });
    const status = await checkClaudeUsageAdmission("claude-sonnet-5-5", { now: () => now, identity, probe: async () => freshQuota, statePath });
    expect(status).toMatchObject({ state: "exhausted", resetAt: Date.UTC(2026, 9, 8, 15, 0) });
  });
});

describe("claude-cli adapter admission", () => {
  const provider = { adapter: "claude-cli", baseUrl: CLAUDE_CLI_PROFILE.canonicalBaseUrl } as OcxProviderConfig;
  const parsed = { modelId: "claude-sonnet-5-5", stream: true, options: {}, context: { messages: [{ role: "user", content: "hello", timestamp: 0 }] } } as OcxParsedRequest;

  const limit = "You've hit your limit · resets 3pm (UTC)";
  const now = Date.UTC(2026, 9, 8, 12, 0);
  const child = (lines: unknown[], stderr = "", exitCode = 0, failure?: "spawn" | "stream" | "stdin") => {
    const proc = new EventEmitter() as unknown as ChildProcess;
    proc.stdout = failure === "stream" ? Readable.from((async function* () { throw new Error(limit); })())
      : Readable.from(lines.map(line => new TextEncoder().encode(JSON.stringify(line) + "\n")));
    proc.stderr = Readable.from(stderr ? [stderr] : []);
    proc.stdin = new Writable({ write(_chunk, _encoding, done) { done(); } });
    if (failure === "stdin") proc.stdin.write = () => { throw new Error(limit); };
    proc.kill = () => true;
    proc.exitCode = null;
    setTimeout(() => {
      if (failure === "spawn") proc.emit("error", new Error(limit));
      proc.exitCode = exitCode;
      proc.emit("close", exitCode);
    }, 3);
    return proc;
  };

  for (const failure of ["spawn", "stream", "stdin"] as const) {
    test(`local ${failure} errors do not persist a CLI refusal`, async () => {
      const statePath = tempState();
      const writes: Promise<void>[] = [];
      const adapter = createClaudeCliAdapter(provider, {
        usageAdmission: async () => ({ state: "available", checkedAt: now }),
        usageRefusal: message => { writes.push(recordClaudeUsageRefusal(message, { now: () => now, identity, statePath })); },
        which: () => process.execPath,
        spawn: () => child([], "", 0, failure),
        killGraceMs: 10,
        reapTimeoutMs: 50,
      });
      const events: AdapterEvent[] = [];
      await adapter.runTurn!(parsed,
        { headers: new Headers(), translatorBudget: createTestTranslatorBudget() }, event => events.push(event));
      await Promise.all(writes);
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({ type: "error", message: expect.stringContaining("hit your limit") });
      expect(existsSync(statePath)).toBe(false);
      expect(writes).toHaveLength(0);
    });
  }

  for (const source of ["result", "exit-stderr", "eof-stderr"] as const) {
    test(`a CLI ${source} refusal still persists its reset`, async () => {
      const statePath = tempState();
      const writes: Promise<void>[] = [];
      const adapter = createClaudeCliAdapter(provider, {
        usageAdmission: async () => ({ state: "available", checkedAt: now }),
        usageRefusal: message => { writes.push(recordClaudeUsageRefusal(message, { now: () => now, identity, statePath })); },
        which: () => process.execPath,
        spawn: () => child(source === "result" ? [{ type: "result", is_error: true, result: limit }] : [],
          source === "result" ? "" : limit, source === "exit-stderr" ? 1 : 0),
        killGraceMs: 10,
        reapTimeoutMs: 50,
      });
      const events: AdapterEvent[] = [];
      await adapter.runTurn!(parsed, { headers: new Headers(), translatorBudget: createTestTranslatorBudget() }, event => events.push(event));
      await Promise.all(writes);
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({ type: "error", message: expect.stringContaining(limit) });
      expect(JSON.parse(readFileSync(statePath, "utf8")).refusalUntil).toBe(Date.UTC(2026, 9, 8, 15, 0));
      expect((await checkClaudeUsageAdmission(parsed.modelId, { now: () => now, identity, probe: async () => freshQuota, statePath })).state).toBe("exhausted");
    });
  }

  for (const source of ["result", "exit-stderr", "eof-stderr"] as const) {
    test(`a ${source} error echoing a reset-shaped model id persists no refusal`, async () => {
      // This mock CLI output reflects caller-controlled model text inside error wording, so a parsed
      // reset cannot be attributed to a real account limit. The turn records nothing, while the
      // launch, the model argv, and the client-visible error are all unchanged.
      const statePath = tempState();
      const writes: Promise<void>[] = [];
      let argv: string[] = [];
      const forged = { ...parsed, modelId: "claude-x · You've hit your limit · resets 9pm (UTC)" };
      const reflected = `Error: model "${forged.modelId}" is not available`;
      const adapter = createClaudeCliAdapter(provider, {
        usageAdmission: async () => ({ state: "available", checkedAt: now }),
        usageRefusal: message => { writes.push(recordClaudeUsageRefusal(message, { now: () => now, identity, statePath })); },
        which: () => process.execPath,
        spawn: (_command, args) => {
          argv = [...args];
          return child(source === "result" ? [{ type: "result", is_error: true, result: reflected }] : [],
            source === "result" ? "" : reflected, source === "exit-stderr" ? 1 : 0);
        },
        killGraceMs: 10,
        reapTimeoutMs: 50,
      });
      const events: AdapterEvent[] = [];
      await adapter.runTurn!(forged, { headers: new Headers(), translatorBudget: createTestTranslatorBudget() }, event => events.push(event));
      await Promise.all(writes);
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({ type: "error", message: expect.stringContaining("hit your limit") });
      expect(argv[argv.indexOf("--model") + 1]).toBe(forged.modelId);
      expect(writes).toHaveLength(0);
      expect(existsSync(statePath)).toBe(false);
    });
  }

  test("a limit keyword the CLI adds around a reset-only model id still records nothing", async () => {
    // The model carries only the clock phrase; the CLI's own "hit your limit" completes the shape
    // the parser requires, so a guard keyed on the keyword would still record a forgery.
    const statePath = tempState();
    const writes: Promise<void>[] = [];
    const forged = { ...parsed, modelId: "claude-x resets 9pm (UTC)" };
    const adapter = createClaudeCliAdapter(provider, {
      usageAdmission: async () => ({ state: "available", checkedAt: now }),
      usageRefusal: message => { writes.push(recordClaudeUsageRefusal(message, { now: () => now, identity, statePath })); },
      which: () => process.execPath,
      spawn: () => child([], `You've hit your limit for model '${forged.modelId}'`, 1),
      killGraceMs: 10,
      reapTimeoutMs: 50,
    });
    const events: AdapterEvent[] = [];
    await adapter.runTurn!(forged, { headers: new Headers(), translatorBudget: createTestTranslatorBudget() }, event => events.push(event));
    await Promise.all(writes);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ type: "error", message: expect.stringContaining("hit your limit") });
    expect(writes).toHaveLength(0);
    expect(existsSync(statePath)).toBe(false);
  });

  for (const modelId of [
    "arn:aws:bedrock:us-east-1:123456789012:inference-profile/us.anthropic.claude-sonnet-4-5-20250929-v1:0",
    "us.anthropic.claude-sonnet-4-5@20250929",
    "claude-sonnet-4-5[1m]",
  ]) {
    test(`the legitimate model id ${modelId} still records a CLI refusal`, async () => {
      // Model ids are not charset-restricted: Bedrock ARNs, Vertex @-ids and [1m] aliases all
      // reach the CLI verbatim and a refusal the CLI itself reports keeps recording its reset.
      const statePath = tempState();
      const writes: Promise<void>[] = [];
      let argv: string[] = [];
      const adapter = createClaudeCliAdapter(provider, {
        usageAdmission: async () => ({ state: "available", checkedAt: now }),
        usageRefusal: message => { writes.push(recordClaudeUsageRefusal(message, { now: () => now, identity, statePath })); },
        which: () => process.execPath,
        spawn: (_command, args) => { argv = [...args]; return child([], limit, 1); },
        killGraceMs: 10,
        reapTimeoutMs: 50,
      });
      const events: AdapterEvent[] = [];
      await adapter.runTurn!({ ...parsed, modelId }, { headers: new Headers(), translatorBudget: createTestTranslatorBudget() }, event => events.push(event));
      await Promise.all(writes);
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({ type: "error", message: expect.stringContaining(limit) });
      expect(argv[argv.indexOf("--model") + 1]).toBe(modelId);
      expect(JSON.parse(readFileSync(statePath, "utf8")).refusalUntil).toBe(Date.UTC(2026, 9, 8, 15, 0));
    });
  }

  test("a reset-shaped model id does not weaken the preflight cooldown", async () => {
    let spawned = 0;
    const adapter = createClaudeCliAdapter(provider, {
      usageAdmission: async () => ({ state: "exhausted", checkedAt: 0, resetAt: Date.now() + 60_000, message: "paused" }),
      which: () => "/usr/bin/claude",
      spawn: () => { spawned++; return new EventEmitter() as unknown as ChildProcess; },
    });
    const events: AdapterEvent[] = [];
    await adapter.runTurn!({ ...parsed, modelId: "claude-x resets 9pm (UTC)" },
      { headers: new Headers(), translatorBudget: createTestTranslatorBudget() }, event => events.push(event));
    expect(events).toEqual([expect.objectContaining({ type: "error", status: 429, code: "claude_subscription_cooldown", message: "paused" })]);
    expect(spawned).toBe(0);
  });

  test("a reset-shaped model id runs an ordinary turn unchanged", async () => {
    const statePath = tempState();
    const writes: Promise<void>[] = [];
    const adapter = createClaudeCliAdapter(provider, {
      usageAdmission: async () => ({ state: "available", checkedAt: now }),
      usageRefusal: message => { writes.push(recordClaudeUsageRefusal(message, { now: () => now, identity, statePath })); },
      which: () => process.execPath,
      spawn: () => child([
        { type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "ok" } } },
        { type: "result", subtype: "success", is_error: false, usage: { input_tokens: 3, output_tokens: 1 } },
      ]),
      killGraceMs: 10,
      reapTimeoutMs: 50,
    });
    const events: AdapterEvent[] = [];
    await adapter.runTurn!({ ...parsed, modelId: "claude-x resets 9pm (UTC)" },
      { headers: new Headers(), translatorBudget: createTestTranslatorBudget() }, event => events.push(event));
    await Promise.all(writes);
    expect(events.some(event => event.type === "error")).toBe(false);
    expect(events.at(-1)).toMatchObject({ type: "done", usage: { inputTokens: 3, outputTokens: 1, totalTokens: 4 } });
    expect(writes).toHaveLength(0);
    expect(existsSync(statePath)).toBe(false);
  });

  test("successful output and a bridge rejection do not promote stderr into a refusal", async () => {
    for (const bridge of [false, true]) {
      const statePath = tempState();
      const writes: Promise<void>[] = [];
      const adapter = createClaudeCliAdapter(provider, {
        usageAdmission: async () => ({ state: "available", checkedAt: now }),
        usageRefusal: message => { writes.push(recordClaudeUsageRefusal(message, { now: () => now, identity, statePath })); },
        which: () => process.execPath,
        spawn: () => child(bridge
          ? [{ type: "system", subtype: "init", mcp_servers: [] }, { type: "result", is_error: true, result: limit }]
          : [{ type: "result", result: limit }], limit),
        killGraceMs: 10,
        reapTimeoutMs: 50,
      });
      const events: AdapterEvent[] = [];
      const request: OcxParsedRequest = bridge ? { ...parsed, context: { ...parsed.context,
        tools: [{ name: "read", description: "Read", parameters: { type: "object" } }],
      } } : parsed;
      await adapter.runTurn!(request, { headers: new Headers(), translatorBudget: createTestTranslatorBudget() }, event => events.push(event));
      await Promise.all(writes);
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject(bridge ? { type: "error", code: "tool_bridge_init_mismatch" } : { type: "done" });
      expect(writes).toHaveLength(0);
      expect(existsSync(statePath)).toBe(false);
    }
  });

  test.each([false, true])("launch honors exhaustion measured during login reconfirmation (probe pending: %s)", async pending => {
    const statePath = tempState(), key = "a".repeat(64);
    const started = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    let reads = 0, probes = 0, spawned = 0;
    setClaudeIdentityForTests(async () => {
      if (++reads === 2) { started.resolve(); await release.promise; }
      return { key };
    }, async () => {
      probes++;
      if (pending) {
        release.resolve();
        await Bun.sleep(0); // Let reconfirmation finish while the dashboard probe is still pending.
      }
      return { ...freshQuota, weeklyPercent: 100, claudeExtraUsage: "disabled" };
    });
    try {
      expect(await currentClaudeIdentityKey()).toBe(key);
      const adapter = createClaudeCliAdapter(provider, {
        usageAdmission: model => checkClaudeUsageAdmission(model, { statePath }),
        which: () => process.execPath,
        spawn: () => { spawned++; return child([{ type: "result", subtype: "success" }]); },
      });
      const events: AdapterEvent[] = [];
      const turn = adapter.runTurn!(parsed, { headers: new Headers(), translatorBudget: createTestTranslatorBudget() }, event => events.push(event));
      await started.promise;
      const refresh = await checkClaudeUsageAdmission("", { statePath, dashboard: true, forceRefresh: true });
      release.resolve();
      await turn;
      expect(refresh.state).toBe("exhausted");
      expect(probes).toBe(1);
      expect(spawned).toBe(0);
      expect(events).toEqual([expect.objectContaining({ status: 429, code: "claude_subscription_cooldown" })]);
    } finally { release.resolve(); setClaudeIdentityForTests(); }
  });

  test("passive pool retains only the returning account's enforced refusal", async () => {
    const statePath = tempState(), previous = process.env.OPENCODEX_HOME;
    process.env.OPENCODEX_HOME = dirname(statePath);
    const a = "a".repeat(64), resetAt = Date.now() + 120_000;
    let key = a, probes = 0, reads = 0;
    setClaudeIdentityForTests(() => { reads++; return { key }; }, async () => { probes++; return freshQuota; });
    try {
      ensureQuotaPoolIdentity();
      const observedAt = Date.now() - 10_000;
      await recordClaudeUsageRefusal("", { statePath, now: () => observedAt }, resetAt, a);
      key = "b".repeat(64);
      expect((await checkClaudeUsageAdmission("", { statePath, dashboard: true, forceRefresh: true })).state).toBe("available");
      key = a;
      const adapter = createClaudeCliAdapter(provider, {
        usageAdmission: model => checkClaudeUsageAdmission(model, { statePath }),
        which: () => process.execPath,
        spawn: () => { throw new Error("unexpected launch"); },
      });
      const events: AdapterEvent[] = [];
      await adapter.runTurn!(parsed, { headers: new Headers(), translatorBudget: createTestTranslatorBudget() }, event => events.push(event));
      expect(events).toEqual([expect.objectContaining({ status: 429, code: "claude_subscription_cooldown" })]);
      const before = reads;
      const result = await readQuotaPool({ providers: { "claude-cli": provider } } as OcxConfig, { claudeUsageStatePath: statePath });
      if (!result.ok) throw new Error(result.error);
      expect(result.pool.providers[0]?.accounts[0]?.windows).toEqual([expect.objectContaining({
        id: "refusal", exhausted: true, source: "estimated", resetsAt: new Date(resetAt).toISOString(),
        observedAt: new Date(observedAt).toISOString(),
      })]);
      expect(reads).toBe(before);
      expect(probes).toBe(1);
    } finally {
      setClaudeIdentityForTests();
      resetQuotaPoolIdentityMemoForTests();
      if (previous === undefined) delete process.env.OPENCODEX_HOME;
      else process.env.OPENCODEX_HOME = previous;
    }
  });

  test("concurrent direct launches share the switched account's exhaustion probe before spawn", async () => {
    const statePath = tempState();
    let key = "a".repeat(64), probes = 0, spawned = 0;
    setClaudeIdentityForTests(() => ({ key }), async () => {
      probes++;
      return { ...freshQuota, weeklyPercent: 100, claudeExtraUsage: "disabled" };
    });
    try {
      expect(await currentClaudeIdentityKey()).toBe(key);
      key = "b".repeat(64);
      const adapter = createClaudeCliAdapter(provider, {
        usageAdmission: model => checkClaudeUsageAdmission(model, { statePath }),
        which: () => "/usr/bin/claude",
        spawn: () => { spawned++; throw new Error("unexpected launch"); },
      });
      const launch = async () => {
        const events: AdapterEvent[] = [];
        await adapter.runTurn!(parsed, { headers: new Headers(), translatorBudget: createTestTranslatorBudget() }, event => events.push(event));
        return events;
      };
      const results = await Promise.all([launch(), launch()]);
      expect(spawned).toBe(0);
      expect(probes).toBe(1);
      for (const events of results) expect(events).toEqual([expect.objectContaining({ status: 429, code: "claude_subscription_cooldown" })]);
    } finally { setClaudeIdentityForTests(); }
  });

  test("a failed dashboard login check cannot bypass the returning account's cooldown", async () => {
    const statePath = tempState(), key = "a".repeat(64);
    writeFileSync(statePath, JSON.stringify({ identity: key, checkedAt: Date.now(), refusalUntil: Date.now() + 60_000 }));
    let restored = false, spawned = 0;
    setClaudeIdentityForTests(() => restored ? { key } : null, async () => freshQuota);
    try {
      expect((await checkClaudeUsageAdmission("", { statePath, dashboard: true, forceRefresh: true })).state).toBe("unknown");
      restored = true;
      const adapter = createClaudeCliAdapter(provider, {
        usageAdmission: model => checkClaudeUsageAdmission(model, { statePath }),
        which: () => "/usr/bin/claude",
        spawn: () => { spawned++; throw new Error("unexpected launch"); },
      });
      const events: AdapterEvent[] = [];
      await adapter.runTurn!(parsed, { headers: new Headers(), translatorBudget: createTestTranslatorBudget() }, event => events.push(event));
      expect(spawned).toBe(0);
      expect(events).toEqual([expect.objectContaining({ status: 429, code: "claude_subscription_cooldown" })]);
    } finally { setClaudeIdentityForTests(); }
  });

  test("a superseded initial login honors the dashboard-confirmed account's cooldown before spawn", async () => {
    const statePath = tempState(), next = "b".repeat(64);
    writeFileSync(statePath, JSON.stringify({ identity: next, checkedAt: Date.now(), refusalUntil: Date.now() + 60_000 }));
    const started = Promise.withResolvers<void>(), initial = Promise.withResolvers<{ key: string }>();
    let spawned = 0;
    setClaudeIdentityForTests(fresh => {
      if (fresh) return { key: next };
      started.resolve();
      return initial.promise;
    }, async () => freshQuota);
    try {
      const adapter = createClaudeCliAdapter(provider, {
        usageAdmission: model => checkClaudeUsageAdmission(model, { statePath }),
        which: () => "/usr/bin/claude",
        spawn: () => { spawned++; throw new Error("unexpected launch"); },
      });
      const events: AdapterEvent[] = [];
      const turn = adapter.runTurn!(parsed, { headers: new Headers(), translatorBudget: createTestTranslatorBudget() }, event => events.push(event));
      await started.promise;
      const refreshed = await checkClaudeUsageAdmission("", { statePath, dashboard: true, forceRefresh: true });
      initial.resolve({ key: "a".repeat(64) });
      await turn;
      expect(refreshed.state).toBe("exhausted");
      expect(spawned).toBe(0);
      expect(events).toEqual([expect.objectContaining({ status: 429, code: "claude_subscription_cooldown" })]);
    } finally { setClaudeIdentityForTests(); }
  });

  test("a superseded probe honors fresh dashboard exhaustion for the new account before spawn", async () => {
    const statePath = tempState(), first = "a".repeat(64);
    const started = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    let key = first, spawned = 0;
    setClaudeIdentityForTests(() => ({ key }), async () => {
      if (key !== first) return { updatedAt: Date.now(), fiveHourPercent: 100, claudeExtraUsage: "disabled" };
      started.resolve();
      await release.promise;
      return freshQuota;
    });
    try {
      const adapter = createClaudeCliAdapter(provider, {
        usageAdmission: model => checkClaudeUsageAdmission(model, { statePath }),
        which: () => "/usr/bin/claude",
        spawn: () => { spawned++; throw new Error("unexpected launch"); },
      });
      const events: AdapterEvent[] = [];
      const turn = adapter.runTurn!(parsed, { headers: new Headers(), translatorBudget: createTestTranslatorBudget() }, event => events.push(event));
      await started.promise;
      key = "b".repeat(64);
      const refreshed = await checkClaudeUsageAdmission("", { statePath, dashboard: true, forceRefresh: true });
      release.resolve();
      await turn;
      expect(refreshed.state).toBe("exhausted");
      expect(spawned).toBe(0);
      expect(events).toEqual([expect.objectContaining({ status: 429, code: "claude_subscription_cooldown" })]);
    } finally { setClaudeIdentityForTests(); }
  });

  test("switch during admission honors the new account's live refusal before spawn", async () => {
    const statePath = tempState(), next = "b".repeat(64);
    writeFileSync(statePath, JSON.stringify({ identity: next, checkedAt: Date.now(), refusalUntil: Date.now() + 60_000 }));
    let key = "a".repeat(64), spawned = 0;
    setClaudeIdentityForTests(() => ({ key }), async () => { key = next; return freshQuota; });
    try {
      const adapter = createClaudeCliAdapter(provider, {
        usageAdmission: model => checkClaudeUsageAdmission(model, { statePath }),
        which: () => "/usr/bin/claude",
        spawn: () => { spawned++; throw new Error("unexpected launch"); },
      });
      const events: AdapterEvent[] = [];
      await adapter.runTurn!(parsed, { headers: new Headers(), translatorBudget: createTestTranslatorBudget() }, event => events.push(event));
      expect(spawned).toBe(0);
      expect(events).toEqual([expect.objectContaining({ status: 429, code: "claude_subscription_cooldown" })]);
    } finally { setClaudeIdentityForTests(); }
  });

  test("an exhausted subscription is refused with a 429 cooldown before any spawn", async () => {
    let spawned = 0;
    const adapter = createClaudeCliAdapter(provider, {
      usageAdmission: async () => ({ state: "exhausted", checkedAt: 0, resetAt: Date.now() + 60_000, message: "paused" }),
      which: () => "/usr/bin/claude",
      spawn: () => { spawned++; return new EventEmitter() as unknown as ChildProcess; },
    });
    const events: AdapterEvent[] = [];
    await adapter.runTurn!(parsed, { headers: new Headers(), translatorBudget: createTestTranslatorBudget() }, event => events.push(event));
    expect(events).toEqual([expect.objectContaining({ type: "error", status: 429, code: "claude_subscription_cooldown", message: "paused" })]);
    expect(spawned).toBe(0);
  });

  test("the child env keeps CLAUDE_CONFIG_DIR so the CLI and the preflight read one profile", () => {
    const previous = process.env.CLAUDE_CONFIG_DIR;
    try {
      process.env.CLAUDE_CONFIG_DIR = "/tmp/ocx-claude-profile";
      expect(buildChildEnv(CLAUDE_CLI_PROFILE, "").CLAUDE_CONFIG_DIR).toBe("/tmp/ocx-claude-profile");
      delete process.env.CLAUDE_CONFIG_DIR;
      expect("CLAUDE_CONFIG_DIR" in buildChildEnv(CLAUDE_CLI_PROFILE, "")).toBe(false);
    } finally {
      if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = previous;
    }
  });
});

test("an exhausted Claude subscription is refused before dispatch with 429 and Retry-After; no CLI is spawned", async () => {
  const definition = getAdapterDefinition("claude-cli")! as any;
  const originalCreate = definition.create;
  const releaseSpend = acquireOwnedSpendHome();
  let spawned = 0;
  const resetAt = Date.now() + 90_000;
  setClaudeUsagePreflightForTests(async () => ({ state: "exhausted", checkedAt: Date.now(), resetAt, message: "Claude subscription limits are exhausted." }));
  definition.create = (provider: any) => createClaudeCliAdapter(provider, {
    usageAdmission: async () => ({ state: "available", checkedAt: 0 }),
    usageRefusal: () => {},
    which: () => process.execPath,
    spawn: () => { spawned++; throw new Error("the CLI must not start"); },
  });
  const config = { port: 0, defaultProvider: "claude-cli", providers: {
    "claude-cli": { adapter: "claude-cli", baseUrl: "https://api.anthropic.com", authMode: "key", selectedModels: ["claude-sonnet-5-5"] },
  } } as OcxConfig;
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: req => handleResponses(req, config, { model: "", provider: "" }) });
  try {
    const res = await fetch(`http://127.0.0.1:${server.port}/v1/responses`, { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "claude-cli/claude-sonnet-5-5", stream: false, input: "hello" }) });
    const body = await res.json() as any;
    expect(res.status).toBe(429);
    expect(body.error.code).toBe("claude_subscription_cooldown");
    const retryAfter = Number(res.headers.get("retry-after"));
    expect(retryAfter).toBeGreaterThan(60);
    expect(retryAfter).toBeLessThanOrEqual(90);
    expect(spawned).toBe(0);
  } finally {
    await server.stop(true);
    definition.create = originalCreate;
    setClaudeUsagePreflightForTests();
    releaseSpend();
  }
}, 20000);
