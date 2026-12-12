/** Resolve the trusted, memory-only ownership seed for Antigravity ACP continuations. */
import { authorizationCredential } from "../lib/authorization-scheme";
import type { OcxConfig } from "../types";
import {
  AGY_ACP_HOME_LOCAL_PRINCIPAL_SEED,
  keyedAgyAcpPrincipalSeed,
  validAgyAcpPrincipalSeed,
} from "../adapters/agy-acp/principal";
import {
  contextPrincipalIdOf,
  resolveDataPlaneAdmissionSecret,
  type DataPlaneAdmission,
  type DataPlaneAdmissionSource,
} from "./auth-cors";

/** One unambiguous caller conversation identity across the accepted wire spellings. */
export function stableAgyAcpThreadId(headers: Headers): string | undefined {
  const identities = new Set([
    headers.get("thread-id")?.trim(),
    headers.get("session_id")?.trim(),
    headers.get("session-id")?.trim(),
  ].filter((value): value is string => !!value));
  return identities.size === 1 ? identities.values().next().value : undefined;
}

function credentialFromSource(headers: Headers, source: DataPlaneAdmissionSource): string | undefined {
  if (source === "dedicated") return headers.get("x-opencodex-api-key")?.trim() || undefined;
  if (source === "bearer") return authorizationCredential(headers)?.trim() || undefined;
  if (source === "x-api-key") return headers.get("x-api-key")?.trim() || undefined;
  return undefined;
}

function keyedSeedForToken(
  token: string,
  config: Pick<OcxConfig, "apiKeys">,
  source: Exclude<DataPlaneAdmissionSource, "loopback">,
): string | undefined {
  const resolved = resolveDataPlaneAdmissionSecret(token, config, source);
  if (!resolved || resolved.kind === "loopback") return undefined;
  return keyedAgyAcpPrincipalSeed(resolved.kind, resolved.kind === "configured" ? resolved.keyId : "", token);
}

function sameAdmission(resolved: DataPlaneAdmission | null, admission: DataPlaneAdmission): boolean {
  if (!resolved || resolved.kind !== admission.kind) return false;
  if (resolved.kind === "configured" || admission.kind === "configured") {
    if (resolved.kind !== "configured" || admission.kind !== "configured" || resolved.keyId !== admission.keyId) return false;
  }
  const expected = contextPrincipalIdOf(admission);
  return !!expected && contextPrincipalIdOf(resolved) === expected;
}

/**
 * The exact credential fact needed for ACP ownership, or the home-local fact for verified loopback.
 * A caller header never creates this identity by itself: non-loopback admission must still resolve
 * to the same credential that admitted the request, and the loopback fallback is only the already
 * verified loopback admission kind.
 */
export function resolveAgyAcpPrincipalSeed(
  req: Request,
  config: Pick<OcxConfig, "apiKeys">,
  admission: DataPlaneAdmission | undefined,
): string | undefined {
  if (!admission) return undefined;
  if (admission.kind === "loopback") {
    const dedicated = req.headers.get("x-opencodex-api-key")?.trim();
    const bearer = authorizationCredential(req.headers)?.trim();
    const apiKey = req.headers.get("x-api-key")?.trim();
    for (const [token, source] of [[dedicated, "dedicated"], [bearer, "bearer"], [apiKey, "x-api-key"]] as const) {
      if (!token) continue;
      const seed = keyedSeedForToken(token, config, source);
      if (seed) return seed;
    }
    return AGY_ACP_HOME_LOCAL_PRINCIPAL_SEED;
  }
  if (admission.source === "loopback") return undefined;
  const token = credentialFromSource(req.headers, admission.source);
  if (!token) return undefined;
  const resolved = resolveDataPlaneAdmissionSecret(token, config, admission.source);
  if (!resolved || resolved.kind === "loopback" || !sameAdmission(resolved, admission)) return undefined;
  return keyedAgyAcpPrincipalSeed(resolved.kind, resolved.kind === "configured" ? resolved.keyId : "", token);
}

/** Whether a keyed seed retained by a live WebSocket still names a currently admitted secret. */
export function isAgyAcpPrincipalSeedCurrent(seed: string | undefined, config: Pick<OcxConfig, "apiKeys">): boolean {
  if (!validAgyAcpPrincipalSeed(seed)) return false;
  if (seed === AGY_ACP_HOME_LOCAL_PRINCIPAL_SEED) return true;
  const environment = process.env.OPENCODEX_API_AUTH_TOKEN?.trim();
  if (environment && keyedAgyAcpPrincipalSeed("environment", "", environment) === seed) return true;
  for (const key of config.apiKeys ?? []) {
    // The same secret may now resolve to the environment or an earlier configured key.
    if (keyedAgyAcpPrincipalSeed("configured", key.id, key.key) === seed) {
      return keyedSeedForToken(key.key, config, "dedicated") === seed;
    }
    const pending = key.pendingRotation;
    if (pending && keyedAgyAcpPrincipalSeed("configured", key.id, pending.key) === seed) {
      return keyedSeedForToken(pending.key, config, "dedicated") === seed;
    }
  }
  return false;
}
