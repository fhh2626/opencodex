import { probeClaudeCliUsage, readClaudeCliIdentity } from "./usage-probe";
import {
  CLAUDE_USAGE_CACHE_MS as CACHE_MS,
  MAX_DATE_RESET_HORIZON_MS,
  claudeUsageStatePath,
  claudeSignedInIdentity,
  readClaudeUsageSnapshots,
  recordClaudeSignedInIdentity,
  saveClaudeUsageSnapshot,
  type ClaudeUsageSnapshot,
} from "../../providers/claude-cli-usage-state";
import type { ProviderQuota } from "../../providers/quota-types";

export type ClaudeAdmission = {
  state: "available" | "exhausted" | "unknown";
  checkedAt: number;
  resetAt?: number;
  message?: string;
};
type Identity = NonNullable<Awaited<ReturnType<typeof readClaudeCliIdentity>>>;
export type AdmissionDeps = {
  now?: () => number;
  /** Resolve the signed-in account. `fresh` bypasses the short in-memory identity cache. */
  identity?: (fresh?: boolean) => Identity | null | Promise<Identity | null>;
  probe?: () => Promise<ProviderQuota | null>;
  forceRefresh?: boolean;
  dashboard?: boolean;
  statePath?: string;
};
const inflight = new Map<string, Promise<ClaudeUsageSnapshot | null>>();
let identityCache: { scope: string; at: number; value: Promise<Identity | null> } | undefined;
let identityOverride: ((fresh?: boolean) => Identity | null | Promise<Identity | null>) | undefined;
let identityReads = 0;
let recordedIdentityRead = 0;
let identityGeneration = 0;

let probeOverride: AdmissionDeps["probe"];

/**
 * A burst of turns shares one `claude auth status` read.
 * Every read is recorded, newest read wins, so a published quota row can tell it was superseded.
 */
function localIdentity(fresh = false): Promise<Identity | null> {
  const scope = process.env.CLAUDE_CONFIG_DIR?.trim() ?? "";
  const now = Date.now();
  if (!fresh && identityCache && identityCache.scope === scope && now - identityCache.at < CACHE_MS) return identityCache.value;
  const read = ++identityReads;
  const override = identityOverride;
  const value = (override ? Promise.resolve().then(() => override(fresh)) : readClaudeCliIdentity())
    .catch(() => null)
    .then(identity => {
      if (read > recordedIdentityRead) {
        recordedIdentityRead = read;
        const key = identity?.key ?? null;
        if (key !== claudeSignedInIdentity()) identityGeneration++;
        recordClaudeSignedInIdentity(key);
      }
      return identity?.key === claudeSignedInIdentity() ? identity : null;
    });
  identityCache = { scope, at: now, value };
  return value;
}

/** Test seam for the signed-in account; call with no argument to restore the real sign-in read. */
export function setClaudeIdentityForTests(fn?: AdmissionDeps["identity"], probe?: AdmissionDeps["probe"]): void {
  identityOverride = fn;
  probeOverride = probe;
  recordedIdentityRead = identityReads;
  identityCache = undefined;
  recordClaudeSignedInIdentity(null);
}

/**
 * The signed-in account's hashed key, or null when signed out or the sign-in cannot be read. Only
 * the key leaves this module, never the access token. `fresh` bypasses the identity cache.
 */
export async function currentClaudeIdentityKey(fresh = false): Promise<string | null> {
  return (await resolveIdentity({}, fresh))?.key ?? null;
}
async function resolveIdentity(deps: AdmissionDeps, fresh = false): Promise<Identity | null> {
  try { return await (deps.identity ?? localIdentity)(fresh); } catch { return null; }
}
function finite(value: unknown): value is number { return typeof value === "number" && Number.isFinite(value); }
/** Windows that gate this model: the plan windows plus custom windows in scope for its family. */
function applicableWindows(quota: ProviderQuota | undefined, model: string, allFamilies = false): { percent?: number; resetAt?: number }[] {
  const family = /opus|sonnet|fable|haiku/i.exec(model)?.[0]?.toLowerCase();
  return [
    { percent: quota?.fiveHourPercent, resetAt: quota?.fiveHourResetAt },
    { percent: quota?.weeklyPercent, resetAt: quota?.weeklyResetAt },
    ...(quota?.customWindows ?? []).filter(w => allFamilies || w.scope !== "model" || w.label.toLowerCase() === family),
  ];
}
/** A reset time in the proxy host's own time zone (or the given one), with the zone named. */
export function formatClaudeReset(resetAt: number, timeZone?: string): string {
  return new Intl.DateTimeFormat("en-US", {
    ...(timeZone ? { timeZone } : {}), month: "short", day: "numeric", hour: "numeric", minute: "2-digit", timeZoneName: "short",
  }).format(resetAt);
}
function full(w: { percent?: number }): boolean { return finite(w.percent) && w.percent >= 100; }
function admission(snapshot: ClaudeUsageSnapshot, model: string, now: number): ClaudeAdmission {
  const quota = snapshot.quota;
  const planExhausted = applicableWindows(quota, model).filter(w => full(w) && (!finite(w.resetAt) || w.resetAt > now));
  const extraEnabled = quota?.claudeExtraUsage === "enabled";
  const exhausted = extraEnabled ? [] : planExhausted;
  if (finite(snapshot.refusalUntil) && snapshot.refusalUntil > now) exhausted.push({ percent: 100, resetAt: snapshot.refusalUntil });
  if (exhausted.length) {
    const resets = exhausted.map(w => w.resetAt).filter(finite);
    // Unknown reset windows require another read after the short cache, not an invented reset date.
    const resetAt = resets.length === exhausted.length ? Math.max(...resets) : Math.max(snapshot.checkedAt + CACHE_MS, ...resets);
    return { state: "exhausted", checkedAt: snapshot.checkedAt, resetAt, message: `Claude subscription limits are exhausted. Claude launches are paused until ${formatClaudeReset(resetAt)}, then usage will be checked again.` };
  }
  // Extra usage can outlive plan windows; the CLI still enforces the wallet and spend limit.
  const measured = applicableWindows(quota, model).some(w => finite(w.percent) && (!finite(w.resetAt) || w.resetAt > now));
  return { state: measured && !planExhausted.length ? "available" : "unknown", checkedAt: snapshot.checkedAt };
}

/**
 * Read-only quota preflight for a `claude-cli` launch. Fails open: any local or upstream failure
 * reports `unknown`, which admits the turn and lets the CLI report its own limit.
 */
export async function checkClaudeUsageAdmission(model = "", deps: AdmissionDeps = {}): Promise<ClaudeAdmission> {
  try {
    return await checkAdmission(model, deps);
  } catch {
    return { state: "unknown", checkedAt: (deps.now ?? Date.now)() };
  }
}

function accountSnapshots(path: string, identity: Identity, now: number): ClaudeUsageSnapshot[] {
  const rows = readClaudeUsageSnapshots(path, now);
  const current = rows.filter(s => s.identity === identity.key);
  if (!identity.legacyKey) return current;
  // A UUID-only snapshot predates CLI probes. Carry its live deadline, never its measurement or freshness.
  const until = Math.max(...rows.filter(s => s.identity === identity.legacyKey).map(s => s.refusalUntil ?? 0));
  if (until > now && until - now <= MAX_DATE_RESET_HORIZON_MS) {
    if (!current.length) current.push({ identity: identity.key, checkedAt: 0 });
    for (const row of current) row.refusalUntil = Math.max(row.refusalUntil ?? 0, until);
  }
  return current;
}

function cachedAdmission(rows: ClaudeUsageSnapshot[], model: string, now: number, dashboard = false): ClaudeAdmission | undefined {
  const cached = rows.sort((a, b) => b.checkedAt - a.checkedAt || (b.refusalUntil ?? 0) - (a.refusalUntil ?? 0))[0];
  if (!cached) return;
  // A deadline-only memory row can outlive a failed write beside a newer disk measurement.
  const until = Math.max(...rows.map(row => row.refusalUntil ?? 0));
  if (until > now) cached.refusalUntil = until;
  if (!dashboard && until > now) return admission(cached, model, now);
  // Refresh early when a recorded refusal or full in-scope window resets after this reading.
  const crossedReset = [cached.refusalUntil, ...applicableWindows(cached.quota, model, dashboard).filter(full).map(w => w.resetAt)]
    .some(reset => finite(reset) && cached.checkedAt < reset && reset <= now);
  if (!crossedReset && now >= cached.checkedAt && now - cached.checkedAt < CACHE_MS) return admission(cached, model, now);
}

/** A superseded status or measurement cannot admit a turn past the confirmed login's cooldown. */
async function currentRefusalOrUnknown(model: string, deps: AdmissionDeps, path: string): Promise<ClaudeAdmission> {
  const current = deps.identity ? await resolveIdentity(deps, true) : await identityCache?.value;
  const checkedAt = (deps.now ?? Date.now)();
  if (current && (deps.identity || current.key === claudeSignedInIdentity())) {
    const rows = accountSnapshots(path, current, checkedAt);
    const refusalUntil = Math.max(...rows.map(row => row.refusalUntil ?? 0));
    if (refusalUntil > checkedAt) return admission({ identity: current.key, checkedAt, refusalUntil }, model, checkedAt);
    const status = cachedAdmission(rows, model, checkedAt);
    if (status?.state === "exhausted") return status;
  }
  return { state: "unknown", checkedAt };
}

async function checkAdmission(model: string, deps: AdmissionDeps): Promise<ClaudeAdmission> {
  const previousLogin = identityCache;
  const login = resolveIdentity(deps, deps.forceRefresh);
  const launch = !deps.dashboard && !deps.identity;
  const cachedLogin = launch && previousLogin && previousLogin === identityCache && recordedIdentityRead === identityReads;
  const initialRead = identityCache;
  let identity = await login;
  let cacheOnly = false;
  const path = claudeUsageStatePath(deps.statePath);
  // Reconfirm settled cache hits, including sign-outs. Concurrent launches join the newer read.
  if (launch && (cachedLogin || initialRead !== identityCache)) {
    if (initialRead === identityCache) void localIdentity(true);
    const latest = identityCache;
    identity = await latest?.value ?? null;
    // A refresh can commit while confirmation waits. Use its confirmed login's fresh
    // measurement or live deadline, without starting another probe under contention.
    if (latest !== identityCache) {
      cacheOnly = true;
      identity = await identityCache?.value ?? null;
    }
  }
  const now = (deps.now ?? Date.now)();
  if (!identity || (!deps.identity && identity.key !== claudeSignedInIdentity())) {
    return !cacheOnly && !deps.identity && claudeSignedInIdentity() ? currentRefusalOrUnknown(model, deps, path) : { state: "unknown", checkedAt: now };
  }
  if (cacheOnly || !deps.forceRefresh) {
    const status = cachedAdmission(accountSnapshots(path, identity, now), model, now, deps.dashboard);
    if (status) return status;
  }
  // /usage selects its own account. Even a return to the same key cannot reuse a pre-switch probe.
  const generation = identityGeneration;
  const requestKey = `${generation}:${path}:${identity.key}`;
  let probe = inflight.get(requestKey);
  if (!probe) {
    if (cacheOnly) return { state: "unknown", checkedAt: now };
    probe = (async () => {
      // A dashboard can reuse a cached measurement, but must confirm the login for a new probe.
      if (deps.dashboard && !deps.identity && previousLogin && previousLogin === identityCache) {
        if ((await localIdentity(true))?.key !== identity.key || generation !== identityGeneration) return null;
      }
      let quota: ProviderQuota | null = null;
      try { quota = await (deps.probe ?? probeOverride ?? probeClaudeCliUsage)(); } catch { /* Unavailable is unknown. */ }
      // A window can reset while the CLI confirms the login. Date the reading before that wait.
      const measuredAt = (deps.now ?? Date.now)();
      // A login change during the probe makes this answer belong to no current account: neither
      // persist it nor admit or refuse with it.
      if ((await resolveIdentity(deps, true))?.key !== identity.key || generation !== identityGeneration
        || (!deps.identity && claudeSignedInIdentity() !== identity.key)) return null;
      // Merge the newest refusal at commit time. Nothing awaits between this read and the write,
      // so a refusal the CLI reported while the probe was in flight is never overwritten.
      const at = (deps.now ?? Date.now)();
      const refusals = accountSnapshots(path, identity, at)
        .map(s => s.refusalUntil)
        .filter((until): until is number => finite(until) && until > at);
      const refusalUntil = refusals.length ? Math.max(...refusals) : undefined;
      const snapshot: ClaudeUsageSnapshot = { identity: identity.key, checkedAt: quota ? measuredAt : at, ...(quota ? { quota } : {}), ...(refusalUntil ? { refusalUntil } : {}) };
      saveClaudeUsageSnapshot(path, snapshot, undefined, at);
      return snapshot;
    })().finally(() => inflight.delete(requestKey));
    inflight.set(requestKey, probe);
  }
  const snapshot = await probe;
  if (!snapshot || generation !== identityGeneration || (!deps.identity && claudeSignedInIdentity() !== identity.key)) {
    return currentRefusalOrUnknown(model, deps, path);
  }
  return admission(snapshot, model, (deps.now ?? Date.now)());
}

let preflightOverride: ((model: string) => Promise<ClaudeAdmission>) | undefined;

/** Test seam for the pre-dispatch check in the Responses executor; call with no argument to restore. */
export function setClaudeUsagePreflightForTests(fn?: (model: string) => Promise<ClaudeAdmission>): void { preflightOverride = fn; }
/** The pre-dispatch check the Responses executor runs before a claude-cli turn. */
export function claudeUsagePreflight(model: string): Promise<ClaudeAdmission> {
  if (preflightOverride) return preflightOverride(model);
  // Start from the current account before SSE commits. Join a pending status, not a settled login.
  if (identityCache && recordedIdentityRead === identityReads) void localIdentity(true);
  return checkClaudeUsageAdmission(model);
}

// Claude CLI reset clock formats:
// - <=24h: "resets 3pm (Europe/Paris)" or "resets 3:30pm (...)"
// - >24h:  "resets Oct 12, 3pm (America/New_York)", "resets Oct 12 at 3:30pm (UTC)",
//          "resets Jan 1, 2027, 12am (UTC)", or date-only "resets Oct 15 (UTC)".
const CLAUDE_RESET_TIME = /resets?\s+(?:at\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)\s*\(([^)]+)\)/i;
const CLAUDE_RESET_DATE_TIME =
  /resets?\s+(?:on\s+)?(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\s+(\d{1,2})(?:,\s*(\d{4}))?(?:(?:,?\s+at\s+|,\s+|\s+)(\d{1,2})(?::(\d{2}))?\s*(am|pm))?\s*\(([^)]+)\)/i;
const CLAUDE_LIMIT_WORDING =
  /hit.*limit|reached.*limit|usage limit|rate limit|out of (?:extra usage|usage credits)|org is out of usage|spend(?:ing)? (?:cap|limit)|monthly spend/i;
const MONTH_INDEX: Readonly<Record<string, number>> = {
  jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5,
  jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11,
};

/**
 * Whether text carries the reset-clock wording the refusal parser honors. The check is lexical
 * only — no "limit" keyword and no clock resolution against the current time — because the phrase
 * matters wherever it appears: a caller-controlled model id can carry the clock while the CLI's
 * own error wording supplies the limit keyword around it.
 */
export function containsClaudeResetClock(text: string): boolean {
  return CLAUDE_RESET_TIME.test(text) || CLAUDE_RESET_DATE_TIME.test(text);
}

function resolveZonedEpoch(
  timeZone: string,
  year: number,
  monthIndex: number,
  day: number,
  hours: number,
  minute: number,
): number | undefined {
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone, year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
  });
  const parts = (time: number) => Object.fromEntries(
    formatter.formatToParts(time).filter(p => p.type !== "literal").map(p => [p.type, Number(p.value)]),
  );
  const target = Date.UTC(year, monthIndex, day, hours, minute);
  let epoch = target;
  for (let i = 0; i < 3; i++) {
    const p = parts(epoch);
    epoch += target - Date.UTC(p.year!, p.month! - 1, p.day!, p.hour!, p.minute!, p.second!);
  }
  return Number.isFinite(epoch) ? epoch : undefined;
}

/** Parse Claude's explicit next-clock or calendar-date reset, including its IANA timezone. */
export function parseClaudeReset(message: string, now = Date.now()): number | undefined {
  if (!CLAUDE_LIMIT_WORDING.test(message)) return;
  const dateMatch = CLAUDE_RESET_DATE_TIME.exec(message);
  if (dateMatch) {
    const monthIndex = MONTH_INDEX[dateMatch[1]!.toLowerCase().slice(0, 3)];
    const day = Number(dateMatch[2]);
    const explicitYear = dateMatch[3] ? Number(dateMatch[3]) : undefined;
    const rawHour = dateMatch[4] ? Number(dateMatch[4]) : undefined;
    const minute = dateMatch[5] ? Number(dateMatch[5]) : 0;
    const meridiem = dateMatch[6]?.toLowerCase();
    const timeZone = dateMatch[7]!;
    if (monthIndex === undefined || day < 1 || day > 31 || minute > 59) return;
    let hours = 0;
    if (rawHour !== undefined) {
      if (rawHour < 1 || rawHour > 12 || !meridiem) return;
      hours = rawHour % 12 + (meridiem === "pm" ? 12 : 0);
    }
    try {
      const nowFormatter = new Intl.DateTimeFormat("en-US", { timeZone, year: "numeric" });
      const currentYear = Number(nowFormatter.formatToParts(now).find(p => p.type === "year")?.value);
      if (!Number.isFinite(currentYear)) return;
      const years = explicitYear !== undefined ? [explicitYear] : [currentYear, currentYear + 1];
      for (const year of years) {
        // Reject impossible calendar dates like Feb 30 by checking Date.UTC rollover.
        const probe = new Date(Date.UTC(year, monthIndex, day));
        if (probe.getUTCFullYear() !== year || probe.getUTCMonth() !== monthIndex || probe.getUTCDate() !== day) continue;
        const epoch = resolveZonedEpoch(timeZone, year, monthIndex, day, hours, minute);
        if (epoch !== undefined && epoch > now && epoch - now <= MAX_DATE_RESET_HORIZON_MS) return epoch;
      }
    } catch { /* An invalid or unsupported timezone never establishes a cooldown. */ }
    return;
  }
  const match = CLAUDE_RESET_TIME.exec(message);
  if (!match) return;
  const hour = Number(match[1]); const minute = Number(match[2] ?? 0);
  if (hour < 1 || hour > 12 || minute > 59) return;
  const hours = hour % 12 + (match[3]!.toLowerCase() === "pm" ? 12 : 0);
  try {
    const timeZone = match[4]!;
    const formatter = new Intl.DateTimeFormat("en-US", { timeZone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" });
    const date = Object.fromEntries(formatter.formatToParts(now).filter(p => p.type !== "literal").map(p => [p.type, Number(p.value)]));
    for (let dayOffset = 0; dayOffset < 2; dayOffset++) {
      const epoch = resolveZonedEpoch(timeZone, date.year!, date.month! - 1, date.day! + dayOffset, hours, minute);
      if (epoch !== undefined && epoch > now && epoch - now <= 26 * 60 * 60_000) return epoch;
    }
  } catch { /* An invalid or unsupported timezone never establishes a cooldown. */ }
}

/**
 * Remember a limit the CLI itself reported ("You've hit your limit · resets 3pm (Europe/Paris)" or
 * a structured `rate_limit_event` reset epoch) so later launches are refused locally until that
 * reset. Only a valid future reset records anything.
 */
export async function recordClaudeUsageRefusal(
  message: string,
  deps: AdmissionDeps = {},
  structuredResetAtMs?: number,
  expectedIdentity = claudeSignedInIdentity(),
): Promise<void> {
  const now = (deps.now ?? Date.now)();
  const parsedReset = parseClaudeReset(message, now);
  const validStructured = finite(structuredResetAtMs)
    && structuredResetAtMs > now
    && structuredResetAtMs - now <= MAX_DATE_RESET_HORIZON_MS
    ? structuredResetAtMs
    : undefined;
  const until = parsedReset !== undefined && validStructured !== undefined
    ? Math.max(parsedReset, validStructured)
    : (parsedReset ?? validStructured);
  if (!until) return;
  const identity = await resolveIdentity(deps, true);
  if (!identity || (!deps.identity && (identity.key !== expectedIdentity || identity.key !== claudeSignedInIdentity()))) return;
  const path = claudeUsageStatePath(deps.statePath);
  const rows = accountSnapshots(path, identity, now).sort((a,b) => b.checkedAt - a.checkedAt);
  const quota = rows[0]?.quota;
  const refusalUntil = Math.max(until, ...rows.map(row => row.refusalUntil ?? 0));
  const checkedAt = rows[0]?.checkedAt ?? now;
  saveClaudeUsageSnapshot(path, { identity: identity.key, checkedAt, ...(quota ? { quota } : {}), refusalUntil }, now);
}
