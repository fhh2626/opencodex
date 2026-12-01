import { PROXY_ENV_KEYS } from "../../lib/proxy-env";
import { baseScopedEnv } from "../coding-agent/turn";

/** Forward only the host's outbound proxy settings to agy, never the entire host environment. */
export function agyChildEnv(tmp?: string, source: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const env = baseScopedEnv();
  for (const upper of PROXY_ENV_KEYS) {
    for (const key of [upper, upper.toLowerCase()]) {
      const value = source[key]?.trim();
      if (value) env[key] = value;
    }
  }
  // Go HTTP clients read scheme-specific variables. OpenCodex sets only ALL_PROXY for SOCKS5.
  const fallback = env.ALL_PROXY || env.all_proxy;
  for (const key of ["HTTP_PROXY", "HTTPS_PROXY"]) {
    if (fallback && !env[key] && !env[key.toLowerCase()]) env[key] = fallback;
  }
  if (tmp) Object.assign(env, { NO_COLOR: "1", TMPDIR: tmp, TEMP: tmp, TMP: tmp });
  return env;
}
