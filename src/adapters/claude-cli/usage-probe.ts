import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { isTestHomeGuardArmed } from "../../lib/test-home-guard";
import type { ProviderQuota } from "../../providers/quota-types";
import { asRecord } from "../../providers/quota-wire";
import { commandInvocation } from "../../lib/win-exec";
import { killWindowsProcessTreeAsync } from "../coding-agent/process-tree";
import { inspectBatchDispatcher } from "../coding-agent/batch-dispatcher";
import { isBatchDispatcher, resolveCodingAgentBinary } from "../coding-agent/profile";
import { buildChildEnv, findClaudeCliBinary } from "./child";
import { CLAUDE_CLI_PROFILE } from "./profiles";
import { claudeUsageReportQuota } from "./usage-report";

type FakeProcess = {
  spawn: (binary: string, args: string[], options: SpawnOptions) => ChildProcess;
  timeoutMs?: number;
  binary?: string;
};
const isolatedSettings = ["--setting-sources", "", "--settings", '{"disableAllHooks":true}'];
const usageArgs = ["--print", "--verbose", "--input-format", "stream-json", "--output-format", "stream-json",
  "--no-session-persistence", "--tools", "", "--strict-mcp-config", ...isolatedSettings];
const initialize = { type: "control_request", request_id: "usage", request: { subtype: "initialize" } };
const command = { type: "user", parent_tool_use_id: null, session_id: "", message: { role: "user", content: "/usage" } };

/** Do not submit even the literal slash command unless the headless CLI advertises it. */
function supportsUsage(frame: Record<string, unknown>): boolean {
  const response = asRecord(frame.response);
  if (response?.request_id !== initialize.request_id || response.subtype !== "success") return false;
  const commands = asRecord(response.response)?.commands;
  return Array.isArray(commands) && commands.some(entry => {
    const command = asRecord(entry);
    return command?.name === "usage" && command.builtin === true;
  });
}

function collect(child: ChildProcess, usage: boolean, timeoutMs: number): Promise<unknown> {
  return new Promise(resolveResult => {
    let done = false;
    let sent = false;
    let report: unknown;
    let pending = "";
    let bytes = 0;
    const timer = setTimeout(fail, timeoutMs);
    function finish(value: unknown) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolveResult(value);
    }
    function fail() {
      if (done) return;
      done = true;
      clearTimeout(timer);
      const kill = () => { try { child.kill("SIGKILL"); } catch { /* Already exited. */ } };
      // A dispatcher owns a second process; keep its pipes open until taskkill has walked the tree.
      const cleanup = () => {
        child.stdin?.destroy();
        child.stdout?.destroy();
        resolveResult(null);
      };
      if (process.platform === "win32" && child.pid && child.exitCode === null && child.signalCode === null && !child.killed) {
        void killWindowsProcessTreeAsync(child.pid).catch(kill).then(cleanup);
      } else {
        kill();
        cleanup();
      }
    }
    function consume(line: string) {
      if (done || !line.trim()) return;
      const frame = asRecord(JSON.parse(line));
      if (!frame || frame.error || frame.is_error || frame.type === "control_request") return fail();
      if (frame.type === "control_response") {
        if (sent || !supportsUsage(frame)) return fail();
        sent = true;
        child.stdin!.end(JSON.stringify(command) + "\n");
      } else if (frame.type === "assistant") {
        if (!sent || report !== undefined || frame.parent_tool_use_id != null || !frame.usage_report) return fail();
        report = frame.usage_report;
      } else if (frame.type === "result" && frame.subtype !== "success") fail();
    }
    child.on("error", fail);
    child.stdin?.on("error", fail);
    child.stdout?.on("error", fail);
    if (!child.stdin || !child.stdout) return fail();
    child.stdout.setEncoding("utf8").on("data", (text: string) => {
      if (done) return;
      bytes += Buffer.byteLength(text);
      if (bytes > (usage ? 512 * 1024 : 32 * 1024)) return fail();
      pending += text;
      if (!usage || !text.includes("\n")) return;
      const lines = pending.split("\n");
      pending = lines.pop()!;
      try { for (const line of lines) consume(line); } catch { fail(); }
    });
    child.once("close", code => {
      if (done) return;
      if (code !== 0) return finish(null);
      try {
        if (usage) consume(pending);
        finish(usage ? report : JSON.parse(pending));
      } catch { finish(null); }
    });
    try {
      if (usage) child.stdin.write(JSON.stringify(initialize) + "\n");
      else child.stdin.end();
    } catch { fail(); }
  });
}

async function run(usage: boolean, fake?: FakeProcess): Promise<unknown> {
  if (!fake && isTestHomeGuardArmed()) return null;
  let cwd: string | undefined;
  try {
    // Synthetic children may reuse a seeded discovery result but never search the host or seed the cache.
    const binary = resolveCodingAgentBinary(CLAUDE_CLI_PROFILE, fake ? () => fake.binary : findClaudeCliBinary)
      ?? (fake ? "claude" : undefined);
    if (!binary) return null;
    const executable = /[\\/]/.test(binary) ? resolve(binary) : binary;
    const env = buildChildEnv(CLAUDE_CLI_PROFILE, "");
    if (env.CLAUDE_CONFIG_DIR) env.CLAUDE_CONFIG_DIR = resolve(env.CLAUDE_CONFIG_DIR);
    cwd = await mkdtemp(join(tmpdir(), "ocx-claude-quota-"));
    const args = usage ? usageArgs : ["auth", "status", ...isolatedSettings];
    const batch = isBatchDispatcher(executable);
    if (batch && (process.platform !== "win32" || !inspectBatchDispatcher(executable).preservesEmptyArguments)) return null;
    const invocation = batch ? commandInvocation(executable, args, process.platform, { env })
      : { file: executable, args, options: {} };
    const child = (fake ? fake.spawn : spawn)(invocation.file, invocation.args, {
      cwd, env, ...invocation.options, shell: false, windowsHide: true, stdio: ["pipe", "pipe", "ignore"],
    });
    return await collect(child, usage, fake?.timeoutMs ?? (usage ? 12_000 : 5_000));
  } catch { return null; }
  finally { if (cwd) await rm(cwd, { recursive: true, force: true }).catch(() => {}); }
}

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

/** Only fingerprints leave the auth-status boundary. */
export async function readClaudeCliIdentity(fake?: FakeProcess): Promise<{ key: string; legacyKey?: string } | null> {
  const status = asRecord(await run(false, fake));
  if (status?.loggedIn !== true || status.authMethod !== "claude.ai" || status.error || status.apiKeySource) return null;
  const uuid = text(status.accountUuid);
  const account = uuid || text(status.accountId);
  const email = text(status.email);
  const profile = text(status.configDirectory);
  if (!profile || (!account && !email)) return null;
  const seed = ["claude-cli:status:v1", profile, text(status.orgId), account, email];
  const key = createHash("sha256").update(JSON.stringify(seed)).digest("hex");
  return /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(uuid)
    ? { key, legacyKey: createHash("sha256").update(uuid).digest("hex") } : { key };
}

/** Caller verifies the same signed-in identity before and after this isolated process. */
export async function probeClaudeCliUsage(fake?: FakeProcess): Promise<ProviderQuota | null> {
  return claudeUsageReportQuota(await run(true, fake));
}
