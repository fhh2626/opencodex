import { debugProviderDiagnostic } from "../../lib/debug";
import type { AdapterEvent } from "../../types";
import type { AcpFailureCode } from "./acp";
import { AGY_ACP_QUOTA_EXHAUSTED_CODE, AGY_ACP_QUOTA_EXHAUSTED_MESSAGE } from "./quota-banner";

type ErrorEvent = Extract<AdapterEvent, { type: "error" }>;

const LOGIN_MESSAGE = "Antigravity CLI is not signed in. Run `agy acp --login` (or `agy`) and sign in.";
const FAILURE_MESSAGES: Record<Exclude<AcpFailureCode, "agy_login_required">, string> = {
  agy_acp_harness_failed: "The Antigravity CLI lost its agent process during the turn.",
  agy_acp_turn_limit: "The Antigravity CLI stopped at its turn request limit before finishing the answer.",
  agy_acp_cancelled: "The Antigravity CLI cancelled the turn (for example after a refused permission request).",
  agy_acp_protocol: "The Antigravity CLI ended the turn without a valid ACP answer.",
  agy_acp_model_unproven: "The Antigravity CLI did not confirm the selected model, so the turn was not sent.",
  agy_acp_model_switched: "The Antigravity CLI switched away from the selected model during the turn; the turn was cancelled.",
  agy_acp_unsupported_selection: "The Antigravity CLI did not advertise a single model selector, so a supported model cannot be selected.",
  agy_acp_unavailable: "The Antigravity CLI could not be started.",
};

export function failure(code: AcpFailureCode, detail?: string): ErrorEvent {
  debugProviderDiagnostic("agy-acp", "failure", { code });
  if (code === "agy_login_required") return { type: "error", status: 401, errorType: "authentication_error", code, message: LOGIN_MESSAGE };
  const status = code === "agy_acp_unavailable" ? 503 : 502;
  const message = detail ? `${FAILURE_MESSAGES[code]} (${detail})` : FAILURE_MESSAGES[code];
  return { type: "error", status, errorType: status === 503 ? "api_error" : "upstream_error", code, message };
}

export function quotaExhausted(resetAt?: string): ErrorEvent {
  debugProviderDiagnostic("agy-acp", "failure", { code: AGY_ACP_QUOTA_EXHAUSTED_CODE });
  return { type: "error", status: 429, errorType: "rate_limit_error", retryable: false,
    code: AGY_ACP_QUOTA_EXHAUSTED_CODE,
    message: resetAt ? `${AGY_ACP_QUOTA_EXHAUSTED_MESSAGE} (resets at ${resetAt})` : AGY_ACP_QUOTA_EXHAUSTED_MESSAGE };
}
