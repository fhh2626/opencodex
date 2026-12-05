/** Narrowly scoped durable ownership for native Antigravity ACP continuations. */
import { createHash, createHmac } from "node:crypto";

/** Verified loopback admission without a volunteered data-plane key shares one home-local owner. */
export const AGY_ACP_HOME_LOCAL_PRINCIPAL_SEED = "home-local";
const KEYED_SEED_PREFIX = "keyed:";
const KEYED_SEED = /^keyed:[a-f0-9]{64}$/;
const ADMISSION_DIGEST_DOMAIN = "opencodex-agy-acp-admission-v1";
const PRINCIPAL_HMAC_DOMAIN = "opencodex-agy-acp-principal-v1\0";

/** Content-free memory token for one exact admission secret; never persisted or forwarded as-is. */
export function keyedAgyAcpPrincipalSeed(kind: "configured" | "environment", keyId: string, credential: string): string {
  return KEYED_SEED_PREFIX + createHash("sha256")
    .update(JSON.stringify([ADMISSION_DIGEST_DOMAIN, kind, keyId, credential]))
    .digest("hex");
}

export function validAgyAcpPrincipalSeed(seed: string | undefined): seed is string {
  return seed === AGY_ACP_HOME_LOCAL_PRINCIPAL_SEED || (seed !== undefined && KEYED_SEED.test(seed));
}

/** Bind a seed to this install's private ACP store key. Rotation of the admission secret stays a different owner. */
export function durableAgyAcpPrincipal(principalSecret: string, seed: string | undefined): string | undefined {
  if (!/^[a-f0-9]{64}$/.test(principalSecret) || !validAgyAcpPrincipalSeed(seed)) return undefined;
  return createHmac("sha256", Buffer.from(principalSecret, "hex"))
    .update(PRINCIPAL_HMAC_DOMAIN)
    .update(seed)
    .digest("hex");
}
