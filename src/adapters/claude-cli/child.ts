import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { isBatchDispatcher, whichFromPath, type WhichFn } from "../coding-agent/profile";
import { baseScopedEnv } from "../coding-agent/turn";
import type { ClaudeCliProfile } from "./profiles";
import { parseValidAutoCompactWindow } from "./stream-control";

/** Prefer a native install over a Windows batch dispatcher that may drop empty arguments. */
export function findClaudeCliBinary(
  candidate: string,
  pathLookup: WhichFn = whichFromPath,
  userHome = homedir(),
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  const onPath = pathLookup(candidate);
  if (candidate !== "claude") return onPath;
  if (onPath && !(platform === "win32" && isBatchDispatcher(onPath))) return onPath;
  const exe = platform === "win32" ? "claude.exe" : "claude";
  return [join(userHome, ".local", "bin", exe), join(userHome, ".claude", "local", exe)].find(path => existsSync(path)) ?? onPath;
}

/** Suppress updates, crash reports and nonessential traffic on every invocation. */
export const CLAUDE_CLI_QUIET_ENV: Readonly<Record<string, string>> = {
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
  CLAUDE_CODE_DISABLE_FEEDBACK_SURVEY: "1",
  CLAUDE_CODE_DISABLE_OFFICIAL_MARKETPLACE_AUTOINSTALL: "1",
  CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "1",
  CLAUDE_CODE_DISABLE_TERMINAL_TITLE: "1",
  DISABLE_AUTOUPDATER: "1",
  DISABLE_INSTALLATION_CHECKS: "1",
  DISABLE_TELEMETRY: "1",
  DISABLE_ERROR_REPORTING: "1",
  DISABLE_FEEDBACK_COMMAND: "1",
};

/**
 * The CLI owns sign-in. Never inherit ANTHROPIC_* credentials or proxy overrides.
 * `claude auth status` needs USER (not LOGNAME) to resolve the signed-in account;
 * preserve it and the optional profile selector across turns and quota probes.
 */
export function buildChildEnv(
  _profile: ClaudeCliProfile,
  _apiKey: string,
  options?: { resume?: boolean },
): Record<string, string> {
  const env: Record<string, string> = {
    ...baseScopedEnv(),
    ...CLAUDE_CLI_QUIET_ENV,
    CLAUDE_CODE_ENTRYPOINT: "opencodex",
  };
  const user = process.env.USER;
  if (user) env.USER = user;
  const configDir = process.env.CLAUDE_CONFIG_DIR?.trim();
  if (configDir) env.CLAUDE_CONFIG_DIR = configDir;
  const autoCompactWindow = parseValidAutoCompactWindow(process.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW);
  if (autoCompactWindow !== undefined) {
    env.CLAUDE_CODE_AUTO_COMPACT_WINDOW = String(autoCompactWindow);
  }
  if (options?.resume) {
    const inherited = process.env.MCP_CONNECTION_NONBLOCKING?.trim();
    env.MCP_CONNECTION_NONBLOCKING = inherited === "0" || inherited === "1" ? inherited : "0";
  }
  return env;
}
