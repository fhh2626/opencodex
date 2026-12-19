/**
 * The last Claude Code subscription observation, persisted beside the proxy's other state.
 *
 * The read model lives here rather than in `src/adapters/claude-cli/usage-admission.ts` because
 * `/api/provider-quotas` reads it as well, and `src/providers/quota.ts` is statically reachable
 * from `src/server/responses/core.ts`: importing the adapter would drag its
 * child-process layer into every install. The adapter owns identity resolution and gating; this
 * module owns only the file.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { getConfigDir } from "../config/paths";
import { isWeeklyAllowancePercent, type ProviderQuota } from "./quota-types";

export type ClaudeUsageSnapshot = {
  identity: string;
  checkedAt: number;
  quota?: ProviderQuota;
  refusalUntil?: number;
};

type ObservedSnapshot = ClaudeUsageSnapshot & { refusalAt?: number };
export type ClaudeUsageObservation = Readonly<ObservedSnapshot>;

type StoredSnapshot = ClaudeUsageSnapshot & {
  otherRefusals?: Record<string, number>;
  refusalObservedAt?: Record<string, number>;
  quotaCheckedAt?: number;
};
// Only probe commits advance this marker, including two probes in the same millisecond.
const latestProbe = new Map<string, ClaudeUsageSnapshot>();
const memory = new Map<string, StoredSnapshot>();
export const CLAUDE_USAGE_CACHE_MS = 60_000;

/** A forced refresh may reconcile a newer concurrent measurement, never an older disk row. */
export function captureClaudeUsageRefresh(): (row: ClaudeUsageObservation) => boolean {
  const path = claudeUsageStatePath();
  const before = latestProbe.get(path);
  return row => {
    const current = latestProbe.get(path);
    return !!current && current !== before && current.identity === row.identity && current.quota === row.quota;
  };
}
const MAX_OTHER_REFUSALS = 64;
export const MAX_DATE_RESET_HORIZON_MS = 35 * 24 * 60 * 60_000;
let signedInIdentity: string | null = null;

/** The adapter records every sign-in read here, so a published report can tell it was superseded. */
export function recordClaudeSignedInIdentity(identity: string | null): void { signedInIdentity = identity; }

/** The hashed key of the last sign-in read, or null when signed out, unreadable or not yet read. */
export function claudeSignedInIdentity(): string | null { return signedInIdentity; }

export function claudeUsageStatePath(statePath?: string): string {
  return statePath ?? join(getConfigDir(), "claude-usage-admission.json");
}

function finite(value: unknown): value is number { return typeof value === "number" && Number.isFinite(value); }

/**
 * The admission file, or undefined when it is missing or any field fails validation. A rejected
 * file reads as "never checked", so a corrupt cache can neither admit nor refuse a launch.
 */
export function loadClaudeUsageSnapshot(path: string): StoredSnapshot | undefined {
  try {
    const saved = JSON.parse(readFileSync(path, "utf8"));
    if (typeof saved.identity !== "string" || !Number.isFinite(saved.checkedAt)) return;
    if (saved.quotaCheckedAt !== undefined && !finite(saved.quotaCheckedAt)) return;
    if (saved.refusalUntil !== undefined && !finite(saved.refusalUntil)) return;
    if (saved.otherRefusals !== undefined) {
      const others = saved.otherRefusals;
      if (!others || typeof others !== "object" || Array.isArray(others)) return;
      const entries = Object.entries(others);
      if (entries.length > MAX_OTHER_REFUSALS || entries.some(([key, until]) =>
        key === saved.identity || !validRefusal(key, until, saved.checkedAt))) return;
    }
    if (saved.quota !== undefined) {
      const q = saved.quota;
      if (!q || typeof q !== "object" || !finite(q.updatedAt)) return;
      if (q.claudeExtraUsage !== undefined && !["enabled", "disabled", "exhausted"].includes(q.claudeExtraUsage)) return;
      for (const field of ["fiveHourPercent", "fiveHourResetAt", "weeklyPercent", "weeklyResetAt"])
        if (q[field] !== undefined && !finite(q[field])) return;
      // Display-only rows (an inactive model limit) reach the dashboard too, so they pass the same check.
      for (const field of ["customWindows", "displayWindows"]) {
        const windows: unknown = q[field];
        if (windows !== undefined && (!Array.isArray(windows) || !windows.every((w: unknown) => {
          if (!w || typeof w !== "object") return false;
          const row = w as Record<string, unknown>;
          return typeof row.label === "string" && finite(row.percent) && (row.resetAt === undefined || finite(row.resetAt))
            && (row.weeklyAllowancePercent === undefined || isWeeklyAllowancePercent(row.weeklyAllowancePercent));
        }))) return;
      }
    }
    return saved;
  } catch { /* Missing or malformed cache is unknown, never proof of capacity. */ }
  return undefined;
}

function validRefusal(key: string, until: unknown, now: number): until is number {
  return /^[a-f0-9]{64}$/.test(key) && finite(until) && until > now && until - now <= MAX_DATE_RESET_HORIZON_MS;
}

/**
 * Records the snapshot in memory first, then atomically on disk (temp file plus rename, mode 0600).
 * A failed disk write is swallowed: the in-memory copy still gates this process's launches.
 */
export function saveClaudeUsageSnapshot(path: string, snapshot: ClaudeUsageSnapshot, refusalAt?: number, writtenAt = refusalAt ?? snapshot.checkedAt): void {
  // Preserve deadlines, not measurements, when another account becomes current.
  const others = new Map<string, number>();
  const observed: Record<string, number> = {};
  for (const { identity, refusalUntil, refusalAt } of readClaudeUsageSnapshots(path, writtenAt)) {
    if (identity !== snapshot.identity && validRefusal(identity, refusalUntil, writtenAt)
      && refusalUntil > (others.get(identity) ?? 0) && (others.has(identity) || others.size < MAX_OTHER_REFUSALS)) {
      others.set(identity, refusalUntil);
      if (refusalAt !== undefined) observed[identity] = refusalAt;
      else delete observed[identity];
    }
  }
  const saved: StoredSnapshot = { ...snapshot, checkedAt: writtenAt };
  if (refusalAt === undefined) latestProbe.set(path, snapshot);
  if (snapshot.quota && (refusalAt !== undefined || writtenAt !== snapshot.checkedAt)) saved.quotaCheckedAt = snapshot.checkedAt;
  if (others.size) {
    saved.otherRefusals = Object.fromEntries(others);
    saved.refusalObservedAt = observed;
  }
  memory.set(path, saved);
  try {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    const temp = `${path}.${process.pid}.tmp`;
    writeFileSync(temp, JSON.stringify(saved) + "\n", { mode: 0o600 });
    renameSync(temp, path);
  } catch { /* Memory still suppresses launches; no secrets or upstream text are persisted. */ }
}

/** Every snapshot this process can see for the path: the admission file and the in-memory write. */
export function readClaudeUsageSnapshots(path: string, now?: number): ObservedSnapshot[] {
  const rows: ObservedSnapshot[] = [];
  for (const saved of [memory.get(path), loadClaudeUsageSnapshot(path)]) {
    if (!saved) continue;
    const { otherRefusals, refusalObservedAt, quotaCheckedAt, ...latest } = saved;
    rows.push({ ...latest, checkedAt: quotaCheckedAt ?? latest.checkedAt,
      ...(latest.refusalUntil ? { refusalAt: latest.checkedAt } : {}) });
    // Admission never treats a retained deadline as a fresh measurement.
    if (now === undefined) continue;
    for (const [identity, refusalUntil] of Object.entries(otherRefusals ?? {})) {
      const at = refusalObservedAt?.[identity];
      if (refusalUntil > now) rows.push({ identity, checkedAt: 0, refusalUntil,
        ...(finite(at) && at > 0 && at <= saved.checkedAt ? { refusalAt: at } : {}) });
    }
  }
  return rows;
}

/**
 * The newest recorded usage snapshot, from memory or the admission file, optionally only for one
 * account. Read-only: it resolves no sign-in, runs no probe and writes nothing.
 * `identity` is the admission's own SHA-256 account key, never the account uuid itself.
 */
export function peekClaudeUsageObservation(deps: { statePath?: string; identity?: string; now?: number } = {}): ClaudeUsageObservation | null {
  const now = deps.identity ? deps.now : undefined;
  const rows = readClaudeUsageSnapshots(claudeUsageStatePath(deps.statePath), now)
    .filter(row => deps.identity === undefined || row.identity === deps.identity);
  const latest = rows.sort((a, b) => b.checkedAt - a.checkedAt)[0];
  if (!latest || now === undefined) return latest ?? null;
  const refusal = rows.filter(row => row.refusalAt !== undefined && (row.refusalUntil ?? 0) > now)
    .sort((a, b) => b.refusalUntil! - a.refusalUntil!)[0];
  if (refusal) return { ...latest, refusalAt: refusal.refusalAt, refusalUntil: refusal.refusalUntil };
  return latest.checkedAt ? latest : null;
}
