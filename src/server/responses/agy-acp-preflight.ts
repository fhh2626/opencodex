/**
 * Pipeline preflight for the Antigravity ACP provider (plan 080): refuse a turn its use policy forbids
 * with a structured HTTP 403 before sidecars run or a streaming response is committed. The adapter
 * repeats the same check before it starts the CLI, so internal and direct callers cannot bypass it.
 */
import { admitAgyFirstTurn, isAgyFirstTurnBody, isAgyOrdinaryProvenance, isAgyOrdinaryWireTurn } from "../../adapters/agy-acp/first-turn";
import { agyAcpPolicyRefusal } from "../../adapters/agy-acp/policy";
import { admitAgyHistoryImport, AGY_ACP_IMPORT_ENV, AGY_LEGACY_CREATION_HEADER } from "../../adapters/agy-acp/history-import";
import type { RouteResult } from "../../router";
import type { OcxConfig, OcxParsedRequest } from "../../types";
import { isAgyAcpPrincipalSeedCurrent, resolveAgyAcpPrincipalSeed, stableAgyAcpThreadId } from "../agy-acp-principal";
import type { HandleResponsesOptions } from "./core-options";
import { advisorPlanRootConfig } from "./advisor-plan-slot";
import { markProxyError, rememberProxyErrorMessage } from "../../lib/client-error-body";
import { markPolicyCandidateRefusal } from "./policy-request-scope";
import type { RequestLogContext } from "../request-log";

export function agyAcpPreflightResponse(input: {
  adapterName: string;
  requestHeaders: Headers;
  forwardHeaders: Headers;
  /** The parsed request body: the frame's own copy of Codex's turn metadata (memory turns). */
  body: unknown;
  inboundTransport?: "websocket";
  unattendedHttpTurn?: boolean;
  comboAttempt: boolean;
  internalDecisionCall: boolean;
  subagentFallback: boolean;
  logCtx: RequestLogContext;
}): Response | undefined {
  if (input.adapterName !== "agy-acp") return undefined;
  // A marker counts wherever it arrived: on the caller's request or on the forwarded set. The merge
  // is for this decision only; nothing here is forwarded.
  const headers = new Headers(input.requestHeaders);
  input.forwardHeaders.forEach((value, name) => headers.set(name, value));
  const refusal = agyAcpPolicyRefusal({
    headers, body: input.body, comboAttempt: input.comboAttempt, internalDecisionCall: input.internalDecisionCall,
    subagentFallback: input.subagentFallback, inboundTransport: input.inboundTransport, unattendedHttpTurn: input.unattendedHttpTurn,
  });
  if (!refusal) return undefined;
  const response = new Response(JSON.stringify({ error: {
    type: refusal.errorType, code: refusal.code, param: null, message: refusal.message,
  } }), { status: refusal.status, headers: { "Content-Type": "application/json" } });
  rememberProxyErrorMessage(input.logCtx, refusal.message, { status: refusal.status, type: refusal.errorType, code: refusal.code });
  markProxyError(response);
  if (input.comboAttempt) markPolicyCandidateRefusal(response);
  return response;
}

export function directAgyAcpCompactRefusal(route: Pick<RouteResult, "combo" | "routeKind" | "provider">,
  headers: Headers, body: unknown, unattendedHttpTurn: boolean, logCtx: RequestLogContext): Response | undefined {
  // ACP cannot compact the live chat or silently allocate a separate session here.
  // Refuse direct routes before the routed summarizer or its reasoning archive.
  if (route.combo || route.routeKind === "policy" || route.provider.adapter !== "agy-acp") return;
  return agyAcpPreflightResponse({
    adapterName: route.provider.adapter, requestHeaders: headers, forwardHeaders: headers,
    body, unattendedHttpTurn, comboAttempt: false, internalDecisionCall: false, subagentFallback: false, logCtx,
  }) ?? Response.json({ error: {
    type: "invalid_request_error", code: "agy_acp_compaction_unsupported",
    message: "Use another provider for manual compaction. Antigravity ACP does not open a separate background session or compact the live chat in place.",
  } }, { status: 400 });
}

export const AGY_ACP_REPARSE_FIELDS = [
  "_agyAcpThreadId", "_agyAcpPrincipalSeed", "_agyAcpContinuationAuthority", "_agyAcpCompactedTurn", "_agyAcpSummaryTurn",
] as const satisfies readonly (keyof OcxParsedRequest)[];

/** Inspect the original wire request before cache-key promotion or route rewrites. */
export function captureAgyAcpIngress(options: HandleResponsesOptions, req: Request, config: OcxConfig, body: unknown) {
  // Chat and Anthropic bridge bodies look like Responses; only an omitted wire takes the default.
  const inboundWire = options.inboundWire ?? "responses";
  const ordinaryIngress = !!options.admission && !options.agyAcpDisallowFirstTurn
    && !options.comboAttempt && options.policyFallbackCandidate === undefined && !options.directRequest
    && !options.internalDecisionCall && !options.internalSidecarCall && !options.advisorInternal;
  const freshInput = ordinaryIngress && isAgyFirstTurnBody(body, req.headers);
  const responsesIngress = ordinaryIngress && inboundWire === "responses" && !options.inboundTransport && !options.compactionRecoveryKind;
  const compactedTurn = responsesIngress && !freshInput && isAgyOrdinaryWireTurn(body, req.headers);
  const summaryTurn = responsesIngress && isAgyOrdinaryProvenance(body, req.headers);
  return {
    inboundWire,
    stamp(parsed: OcxParsedRequest, inboundOwnThreadId: string | undefined): void {
      const seed = options.agyAcpPrincipalSeed === null ? undefined
        : options.agyAcpPrincipalSeed ?? resolveAgyAcpPrincipalSeed(req, config, options.admission);
      const wireThread = stableAgyAcpThreadId(req.headers);
      // A thread header that disagrees with another session spelling is ambiguous, not a fallback.
      const fallbackThread = inboundOwnThreadId !== undefined && wireThread !== inboundOwnThreadId ? undefined : wireThread;
      const thread = options.agyAcpThreadId === null ? undefined
        : options.agyAcpThreadId !== undefined ? options.agyAcpThreadId.trim() || undefined : fallbackThread;
      parsed._agyAcpPrincipalSeed = seed;
      parsed._agyAcpThreadId = thread;
      if (seed && (thread || (summaryTurn && options.agyAcpThreadId !== null))) {
        parsed._agyAcpContinuationAuthority = {
          seed,
          thread,
          current: () => isAgyAcpPrincipalSeedCurrent(seed, advisorPlanRootConfig(config))
            && !options.abortSignal?.aborted && !req.signal.aborted,
        };
      }
      if (compactedTurn) parsed._agyAcpCompactedTurn = true;
      if (summaryTurn) parsed._agyAcpSummaryTurn = true;
    },
    admit(parsed: OcxParsedRequest, route: Pick<RouteResult, "combo" | "provider" | "routeKind">, subagentFallback: boolean, memoryModel: boolean): void {
      if (route.combo || subagentFallback || memoryModel || route.provider.adapter !== "agy-acp"
        || options.compactionRoutingOverride || options.mainHardLockFallbackOverride || options.shadowCallIntercepted) return;
      if (freshInput) admitAgyFirstTurn(parsed);
      else if (ordinaryIngress && !options.compactionRecoveryKind && process.env[AGY_ACP_IMPORT_ENV] !== "0"
        && !options.agyAcpDisallowHistoryImport && !req.headers.has(AGY_LEGACY_CREATION_HEADER)
        && (route.routeKind === "explicit-provider" || route.routeKind === "explicit-account")
        && isAgyOrdinaryWireTurn(body, req.headers)) admitAgyHistoryImport(parsed, options.agyAcpHistorySourceCompatible);
    },
  };
}
