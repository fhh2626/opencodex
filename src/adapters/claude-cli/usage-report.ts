import type { ProviderQuota } from "../../providers/quota-types";
import { asRecord, toFiniteNumber } from "../../providers/quota-wire";
import { parseAnthropicExtraUsage } from "../../providers/quota/anthropic-usage-windows";

function scopedLabel(scope: unknown): string | undefined {
  const fields = asRecord(scope);
  if (fields?.surface != null) return; // A model-only window cannot represent a surface restriction.
  const name = asRecord(fields?.model)?.display_name;
  if (typeof name !== "string") return;
  const families = ["Fable", "Haiku", "Opus", "Sonnet"].filter(label => new RegExp(`\\b${label}\\b`, "i").test(name));
  return families.length === 1 ? families[0] : undefined;
}

/** SDKUsageReport differs from OAuth usage: is_active selects the indicator, not the gating windows. */
export function claudeUsageReportQuota(report: unknown): ProviderQuota | null {
  const rates = asRecord(asRecord(report)?.rate_limits);
  if (!rates || !Array.isArray(rates.limits)) return null;
  const quota: ProviderQuota = { updatedAt: Date.now() };
  const seen = new Set<string>();
  for (const raw of rates.limits) {
    const row = asRecord(raw);
    if (!row) return null;
    const { kind, percent, resets_at: reset } = row;
    const key = kind === "session" || kind === "weekly_all" ? kind
      : kind === "weekly_scoped" ? scopedLabel(row.scope) : undefined;
    if (!key) continue; // Never turn a surface or an unknown family into a shared limit.
    if (seen.has(key) || typeof percent !== "number" || !Number.isFinite(percent) || percent < 0 || percent > 100) return null;
    seen.add(key);
    let resetAt: number | undefined;
    if (reset !== null) {
      if (typeof reset !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(reset)) return null;
      resetAt = Date.parse(reset);
      if (!Number.isFinite(resetAt)) return null;
    }
    if (key === "session") {
      quota.fiveHourPercent = percent;
      if (resetAt !== undefined) quota.fiveHourResetAt = resetAt;
    } else if (key === "weekly_all") {
      quota.weeklyPercent = percent;
      if (resetAt !== undefined) quota.weeklyResetAt = resetAt;
    } else {
      (quota.customWindows ??= []).push({ label: key, scope: "model", percent, ...(resetAt !== undefined ? { resetAt } : {}) });
    }
  }
  const credits = asRecord(rates.extra_usage);
  // Reject negative CLI meters before the shared parser can clamp them to zero.
  if (credits?.is_enabled === true && [credits.utilization, credits.used_credits, credits.monthly_limit]
    .some(value => (toFiniteNumber(value) ?? 0) < 0)) return null;
  const extra = parseAnthropicExtraUsage(credits);
  if (extra) quota.claudeExtraUsage = extra.state;
  if (!rates.limits.length && extra?.monthlyPercent !== undefined) quota.monthlyPercent = extra.monthlyPercent;
  return seen.size || quota.monthlyPercent !== undefined ? quota : null;
}
