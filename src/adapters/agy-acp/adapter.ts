/**
 * Antigravity CLI over the Agent Client Protocol (`agy acp`): one private child per turn.
 *
 * The official binary owns its own sign-in; this adapter never reads, stores or forwards a Google
 * credential. One account (the CLI's), no rotation, local requests only, Gemini and Claude models only, and
 * interactive use only (see ./policy.ts). runTurn-only: a JSON-RPC session over a child process has no
 * fetch-shaped request, so buildRequest is an identity placeholder and parseStream is disabled.
 *
 * Boundary: the CLI starts in request-review, where every command and any file access outside the
 * workspace (an empty private directory) asks for permission, and this client refuses every ask.
 * `--sandbox` is passed as additional hardening of the agent's terminal commands; Google documents
 * that it has no effect where the sandbox is unavailable, so it is not promised. Allow rules the user
 * set in their own agy settings still apply.
 *
 * Errors carry fixed text only: the child's stderr is drained and discarded, and child-authored error
 * messages, permission titles and frames never reach a client or a log.
 */
import type { AdapterEvent, OcxParsedRequest, OcxProviderConfig, OcxUsage } from "../../types";
import type { IncomingMeta, ProviderAdapter } from "../base";
import { agyAcpNetworkEnv, agyAcpProbeEnv, InvalidProviderEgressError } from "./env";
import { createHarnessFailureScanner } from "./stderr";
import { AcpInvalidArgumentGate } from "./error-envelope";
import { AGY_ACP_QUOTA_EXHAUSTED_CODE, AcpQuotaBannerGate } from "./quota-banner";
import { failure, quotaExhausted } from "./failures";
import { clientTranscriptTokens, floorTranscriptUsage } from "./transcript-usage";
import { AGY_IDLE_RESUME_CLARIFICATION } from "./idle-resume";
import { getConfigDir } from "../../config/paths";
import { SendBudgetExhaustedError } from "../../lib/upstream-retry";
import {
  ACP_AUTH_REQUIRED, MAX_ACP_LINE_BYTES, MAX_ACP_TOTAL_BYTES, acpSystemText, acpTerminal, acpUpdateToEvents,
  acpPromptBlocks, AcpPromptTooLarge, UnsupportedAcpMedia, addAcpMeasuredUsage, classifyFrame, initializeFrame, mapAcpUsage, mapAcpUsageUpdate,
  methodNotFoundFrame, permissionCancelledFrame, type AcpPromptBlock,
  sessionCancelFrame, sessionNewFrame, sessionPromptFrame, sessionResumeFrame, sessionReadFailure, setConfigOptionFrame, detectAcpSystemPromptMode,
  type AcpFailureCode, type AcpReplyError, type AcpSystemPromptMode, type JsonRpcId,
} from "./acp";
import {
  currentSelection, effortLabels, findSelector, matchValue, parseConfigOptions, proveModel,
  type AcpConfigOption, type AcpSelectValue,
} from "./options";
import { AGY_ACP_MIN_VERSION, AGY_INSTALL_HINT, MAX_AGY_VERSION_OUTPUT_LENGTH, probeAgyVersion, readAgyExecutable, resolveAgyBinary, type AgyExecutable, type AgyVersionProbe } from "./binary";
import { AgyAcpCleanupError, AgyAcpTreeCleanupError, agySpawnCreatedNoProcess, createTurnWorkspace, defaultAgyAcpSpawn, reapProcessTree, type AgyAcpChild, type AgyAcpSpawn, type TurnWorkspace } from "./process";
import { agyCatalogSelection, launchForProfile } from "./profiles";
import { agyAcpThreadId, canRebuildAgyHistory, compactedContinuation, continuationInput, newSessionLease, openAgySessionStore, sessionCursor, sessionKey, sessionScope } from "./continuation";
import { isolatedSummaryInput, MAX_SUMMARY_PROMPT_BYTES, MAX_SUMMARY_TEXT_BYTES, scopedSummaryDigest } from "./compaction";
import { durableAgyAcpPrincipal, validAgyAcpPrincipalSeed } from "./principal";
import { takeAgyFirstTurn } from "./first-turn";
import { AGY_IMPORT_ACK, AgyHistoryImportError, agyHistoryChunkPrompt, prepareAgyHistoryImport, takeAgyHistoryImport, type AgyHistoryImport } from "./history-import";
import { AcpTurnOutput } from "./output-redaction";
import { debugProviderDiagnostic } from "../../lib/debug";
import { createAcpImageWorkBudget, fitAcpImages } from "./images";
import { AgyToolCatalogError, CLIENT_TOOL_RESTRICTION, NO_CLIENT_TOOL_INSTRUCTION, stageClientTools } from "./client-tools";
import { agyAcpPolicyRefusal } from "./policy";

/** Identity only: the transport is stdio. Never fetched. */
export const AGY_ACP_IDENTITY_URL = "https://antigravity.google/docs/cli/acp";
export const AGY_ACP_ARGS = ["acp", "--sandbox"] as const;

const TURN_TIMEOUT_MS = 10 * 60 * 1000;
const VERSION_TIMEOUT_MS = 10_000;
const KILL_GRACE_MS = 2_000;
const REAP_TIMEOUT_MS = 5_000;

type ErrorEvent = Extract<AdapterEvent, { type: "error" }>;

function emitVersionFailure(version: Exclude<AgyVersionProbe, { ok: true }>, emit: (event: AdapterEvent) => void): void {
  emit(failure("agy_acp_unavailable", version.reason === "too_old"
    ? `Antigravity CLI ${AGY_ACP_MIN_VERSION.join(".")} or newer is required for ACP; found ${version.version}`
    : "the Antigravity CLI version could not be read"));
}

function invalidRequest(code: string, message: string): ErrorEvent {
  debugProviderDiagnostic("agy-acp", "failure", { code });
  return { type: "error", status: 400, errorType: "invalid_request_error", code, message };
}

function historyRejected(): ErrorEvent {
  return { type: "error", status: 502, errorType: "upstream_error", code: "agy_acp_history_import_failed", retryable: false,
    message: "Antigravity did not confirm a complete history import. No current user prompt was sent, and the partial session will not be retried automatically." };
}

function summaryContextExceeded(): ErrorEvent {
  return invalidRequest("context_length_exceeded", "Context length exceeded: the ACP summary input exceeds the local limit. Split the summary input and retry.");
}

// Trusted direct adapter callers need not supply a live ingress fence. Once
// supplied, neither a changed identity nor a lost admission can authorize a turn.
function currentAuthority(parsed: OcxParsedRequest): boolean {
  const authority = parsed._agyAcpContinuationAuthority;
  if (!authority) return true;
  try {
    return authority.seed === parsed._agyAcpPrincipalSeed && authority.thread === parsed._agyAcpThreadId && authority.current();
  } catch { return false; }
}
const lostAuthority = () => sessionFailure("agy_acp_session_conflict", "This request is no longer authorized to continue the ACP session.");

function sessionFailure(code: string, message: string): ErrorEvent {
  return { type: "error", status: 409, errorType: "invalid_request_error", code, message };
}

export interface AgyAcpDeps {
  spawn?: AgyAcpSpawn;
  resolveBinary?: () => string | undefined;
  probeVersion?: (binary: string, signal?: AbortSignal) => Promise<AgyVersionProbe>;
  createWorkspace?: () => Promise<TurnWorkspace>;
  fitImages?: typeof fitAcpImages;
  clientVersion?: string;
  turnTimeoutMs?: number;
  reap?: (child: AgyAcpChild) => Promise<void>;
  openSessionStore?: typeof openAgySessionStore;
}

/** Run `agy --version` with no shell, a scoped env, a private cwd, bounded output and a timeout. */
async function runVersion(
  binary: string,
  makeWorkspace: () => Promise<TurnWorkspace>,
  spawnChild: AgyAcpSpawn,
  cleanup: (workspace: TurnWorkspace, child?: AgyAcpChild) => Promise<void>,
  signal?: AbortSignal,
): Promise<string | undefined> {
  const executable = readAgyExecutable(binary);
  if (!executable) return undefined;
  let workspace: TurnWorkspace | undefined;
  let child: AgyAcpChild | undefined;
  let spawnFailed = false;
  let version: string | undefined;
  try {
    workspace = await makeWorkspace();
    if (signal?.aborted || readAgyExecutable(binary)?.identity !== executable.identity) throw new Error("Version probe cancelled before spawn");
    const probe = spawnChild(executable.path, ["--version"], { cwd: workspace.dir, env: agyAcpProbeEnv(workspace) });
    child = probe;
    let out: string | undefined = "";
    const exitCode = await new Promise<number | null | undefined>(resolve => {
      const finish = (code?: number | null): void => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        resolve(code);
      };
      const onAbort = (): void => finish();
      const timer = setTimeout(onAbort, VERSION_TIMEOUT_MS);
      probe.on("error", (error: NodeJS.ErrnoException) => {
        spawnFailed = agySpawnCreatedNoProcess(probe, error);
        finish();
      });
      probe.once("close", finish);
      signal?.addEventListener("abort", onAbort, { once: true });
      if (signal?.aborted) return onAbort();
      const { stdin, stdout, stderr } = probe;
      if (!stdin || !stdout || !stderr) {
        out = undefined;
        return; // Wait for the deferred spawn error or closure.
      }
      stdout.setEncoding("utf8");
      stdout.on("data", (chunk: string) => {
        if (out !== undefined) out = out.length + chunk.length <= MAX_AGY_VERSION_OUTPUT_LENGTH ? out + chunk : undefined;
      });
      stderr.on("data", () => {});
      stdin.on("error", () => {});
      stdin.end();
    });
    if (exitCode === 0 && !signal?.aborted) version = out;
  } catch { /* probe failed */ }
  if (workspace) {
    try { await cleanup(workspace, spawnFailed ? undefined : child); } catch (error) {
      if (!(error instanceof AgyAcpCleanupError)) throw error;
      // A natural Windows exit can supply a valid version even though taskkill can no
      // longer confirm its tree. The reaper warns and the workspace stays in place.
      if (!(error instanceof AgyAcpTreeCleanupError) || error.platform !== "win32") return undefined;
    } finally {
      child?.stdout?.destroy();
      child?.stderr?.destroy();
    }
  }
  return signal?.aborted ? undefined : version;
}

function wireModelId(modelId: string): string {
  return modelId.includes("/") ? modelId.slice(modelId.lastIndexOf("/") + 1) : modelId;
}

export function createAgyAcpAdapter(provider: OcxProviderConfig, deps: AgyAcpDeps = {}): ProviderAdapter {
  const spawnChild = deps.spawn ?? defaultAgyAcpSpawn;
  const resolveBinary = deps.resolveBinary ?? (() => resolveAgyBinary());
  const makeWorkspace = deps.createWorkspace ?? (() => createTurnWorkspace(getConfigDir()));
  const reap = deps.reap ?? (child => reapProcessTree(child, { graceMs: KILL_GRACE_MS, reapTimeoutMs: REAP_TIMEOUT_MS }));
  async function cleanup(workspace: TurnWorkspace, child?: AgyAcpChild): Promise<void> {
    if (child) await reap(child);
    await workspace.remove();
  }
  const probeVersion = deps.probeVersion ?? ((binary, signal) =>
    probeAgyVersion(binary, target => runVersion(target, makeWorkspace, spawnChild, cleanup, signal)));
  const fitImages = deps.fitImages ?? fitAcpImages;
  const turnTimeoutMs = deps.turnTimeoutMs ?? TURN_TIMEOUT_MS;

  return {
    name: "agy-acp",
    reportsPhysicalSends: true,

    buildRequest() {
      return { url: provider.baseUrl || AGY_ACP_IDENTITY_URL, method: "POST", headers: {}, body: "" };
    },

    async *parseStream(): AsyncGenerator<AdapterEvent> {
      yield failure("agy_acp_protocol", "runTurn only");
    },

    async runTurn(parsed: OcxParsedRequest, incoming: IncomingMeta, emitToClient: (event: AdapterEvent) => void) {
      const emit = floorTranscriptUsage(emitToClient, () => clientTranscriptTokens(parsed, provider));
      // First, before any probe or spawn: the use policy (defense in depth behind the pipeline preflight).
      const refusal = agyAcpPolicyRefusal({
        headers: incoming.headers, body: parsed._rawBody, comboAttempt: incoming.comboAttempt,
        internalDecisionCall: incoming.internalDecisionCall, subagentFallback: incoming.subagentFallback,
        inboundTransport: incoming.inboundTransport, unattendedHttpTurn: incoming.agyAcpUnattendedHttpTurn,
      });
      if (refusal) {
        debugProviderDiagnostic("agy-acp", "failure", { code: refusal.code });
        emit({ type: "error", ...refusal });
        return;
      }
      if (incoming.abortSignal?.aborted) return;

      if (!currentAuthority(parsed)) { emit(lostAuthority()); return; }
      const summary = parsed._agyAcpSummaryTurn ? isolatedSummaryInput(parsed) : undefined;
      const firstTurn = takeAgyFirstTurn(parsed);
      const historyAdmitted = takeAgyHistoryImport(parsed);
      let history: AgyHistoryImport | undefined;
      const requested = wireModelId(parsed.modelId);
      if (!/^(?:gemini|claude)[-.]/i.test(requested)) {
        emit(invalidRequest("agy_acp_model_not_gemini", "The Antigravity CLI (ACP) provider serves Gemini and Claude models only."));
        return;
      }
      const effort = parsed.options.reasoning;
      const thoughtWanted = effort && effort !== "none" ? effortLabels(effort) : undefined;
      if (effort && effort !== "none" && !thoughtWanted) {
        emit(invalidRequest("agy_acp_effort_not_offered", "This reasoning effort has no Antigravity CLI thinking level."));
        return;
      }

      if (parsed._compactionRequest) {
        emit(invalidRequest("agy_acp_compaction_unsupported", "Use another provider for manual compaction. Antigravity ACP does not open a separate background session or compact the live chat in place."));
        return;
      }
      if ((!summary && !agyAcpThreadId(parsed)) || !validAgyAcpPrincipalSeed(parsed._agyAcpPrincipalSeed)) {
        emit(invalidRequest("agy_acp_session_identity_required", "Antigravity ACP requires a stable thread-id or session_id header for this conversation."));
        return;
      }

      if (summary) {
        // Check the wrapped text before reserving or opening a summary session.
        // Budget for the system prompt even if the CLI carries it separately. Summaries cannot stage tools.
        try { acpPromptBlocks(parsed, true, NO_CLIENT_TOOL_INSTRUCTION, true, MAX_SUMMARY_PROMPT_BYTES); } catch (error) {
          if (!(error instanceof AcpPromptTooLarge)) throw error;
          emit(summaryContextExceeded());
          return;
        }
      }

      if (!summary && !firstTurn) {
        // A non-first turn must not even probe agy for an unbound draft.
        let bound: boolean;
        try {
          const store = (deps.openSessionStore ?? openAgySessionStore)(getConfigDir());
          try {
            const key = sessionKey(parsed, store.principalSecret);
            bound = !!key && !!store.get(key);
          } finally { store.close(); }
        } catch {
          emit(sessionFailure("agy_acp_session_store", "The ACP session store is unavailable."));
          return;
        }
        if (!bound && historyAdmitted) {
          try { history = prepareAgyHistoryImport(parsed, historyAdmitted); } catch (error) {
            if (!(error instanceof AgyHistoryImportError)) throw error;
            emit(invalidRequest(error.code, error.message));
            return;
          }
          if (history) {
            const sends = history.chunks.length + 1;
            incoming.fundAgyHistoryImport?.(sends);
            if (incoming.sendBudget && incoming.sendBudget.remainingBaseSends(sends) < sends) throw new SendBudgetExhaustedError();
          }
        }
        if (!bound && !history) {
          emit(sessionFailure("agy_acp_session_unbound", "No saved ACP session exists for this thread. Select the ACP provider explicitly with compatible history, or start a fresh conversation."));
          return;
        }
      }

      const binary = resolveBinary();
      if (!binary) { emit(failure("agy_acp_unavailable", AGY_INSTALL_HINT)); return; }
      const initial = readAgyExecutable(binary);
      if (!initial) { emit(failure("agy_acp_unavailable", AGY_INSTALL_HINT)); return; }
      let version = await probeVersion(initial.path, incoming.abortSignal);
      if (incoming.abortSignal?.aborted) return;
      if (!version.ok) { emitVersionFailure(version, emit); return; }
      let workspace: TurnWorkspace;
      try { workspace = await makeWorkspace(); } catch {
        emit(failure("agy_acp_unavailable", "no private workspace could be created outside the OpenCodex home"));
        return;
      }

      try {
        let tools: Awaited<ReturnType<typeof stageClientTools>>;
        try {
          tools = await stageClientTools(parsed, workspace.tmp);
        } catch (error) {
          await cleanup(workspace);
          emit(invalidRequest("agy_acp_tool_catalog", error instanceof AgyToolCatalogError ? error.message : "The client tool catalog could not be prepared."));
          return;
        }
        const executable = readAgyExecutable(binary);
        if (incoming.abortSignal?.aborted || !executable) {
          await cleanup(workspace);
          if (!incoming.abortSignal?.aborted) emit(failure("agy_acp_unavailable", AGY_INSTALL_HINT));
          return;
        }
        if (executable.identity !== initial.identity) {
          const refreshed = await probeVersion(executable.path, incoming.abortSignal);
          if (incoming.abortSignal?.aborted || !refreshed.ok || readAgyExecutable(binary)?.identity !== executable.identity) {
            await cleanup(workspace);
            if (!incoming.abortSignal?.aborted) {
              if (!refreshed.ok) emitVersionFailure(refreshed, emit);
              else emit(failure("agy_acp_unavailable", "the Antigravity CLI changed during startup"));
            }
            return;
          }
          version = refreshed;
        }
        if (!currentAuthority(parsed)) { await cleanup(workspace); emit(lostAuthority()); return; }
        let store: ReturnType<typeof openAgySessionStore>;
        try { store = (deps.openSessionStore ?? openAgySessionStore)(getConfigDir()); } catch {
          await cleanup(workspace);
          emit(sessionFailure("agy_acp_session_store", "The ACP session store is unavailable."));
          return;
        }
        // A summary session has no thread binding, even when the caller includes a thread header.
        const key = summary ? "" : sessionKey(parsed, store.principalSecret);
        if (!summary && !key) {
          await cleanup(workspace);
          store.close();
          emit(invalidRequest("agy_acp_session_identity_required", "Antigravity ACP requires a stable thread-id or session_id header for this conversation."));
          return;
        }
        const lease = newSessionLease();
        const turn = { version: version.version, executable, tools, workspace, parsed, incoming, emit, requested, thoughtWanted, store, key: key ?? "", lease, firstTurn, summary, history, historyAdmitted, canQuarantine: true, quarantinePending: false };
        try {
          await driveTurn(turn);
        } finally {
          turn.canQuarantine = false;
          try {
            if (turn.quarantinePending) {
              // Retry only the same guarded transition. Never reopen a corrupted binding.
              try {
                if (store.beginPrompt(turn.key, lease)) store.clearQuarantineMarker(lease);
              } catch { /* keep the marker for recovery after restart */ }
            } else if (!summary && key) store.releasePreparation(key, lease);
          } finally { store.close(); }
        }
      } catch (error) {
        if (!(error instanceof AgyAcpCleanupError)) throw error;
        emit({ type: "error", status: 502, errorType: "upstream_error", code: "agy_acp_protocol", message: error.message });
      }
    },
  };

  async function driveTurn(turn: {
    version: string; tools: Awaited<ReturnType<typeof stageClientTools>>; executable: AgyExecutable; workspace: TurnWorkspace; parsed: OcxParsedRequest; incoming: IncomingMeta;
    emit: (event: AdapterEvent) => void; requested: string; thoughtWanted: readonly string[] | undefined;
    store: ReturnType<typeof openAgySessionStore>; key: string; lease: string; canQuarantine: boolean; quarantinePending: boolean; firstTurn: boolean; summary?: string; history?: AgyHistoryImport;
    historyAdmitted?: () => boolean;
  }): Promise<void> {
    const { tools, workspace, parsed, incoming, emit, requested, thoughtWanted, store, key, lease, firstTurn, summary, historyAdmitted } = turn;
    let { history } = turn;
    let profile: ReturnType<typeof launchForProfile>;
    let profileScope: string;
    try {
      const selection = agyCatalogSelection();
      if (!selection) throw new Error("No account selected");
      profile = launchForProfile(selection.name, turn.version);
      profileScope = selection.authority;
    } catch {
      await cleanup(workspace);
      emit(failure("agy_acp_unavailable", "Check the selected account with ocx account agy list and use agy 1.5.18+ for named accounts."));
      return;
    }
    const scope = sessionScope([incoming.providerName, provider.baseUrl, profileScope]);
    const owner = durableAgyAcpPrincipal(store.principalSecret, parsed._agyAcpPrincipalSeed);
    const summaryScope = sessionScope([scope, owner, requested]);
    let binding: ReturnType<typeof store.get>;
    let input: OcxParsedRequest | undefined;
    let rotation = false;
    try {
      binding = summary ? null : store.get(key);
      input = binding ? continuationInput(parsed, binding.cursor) : parsed;
      if (!input && owner && parsed._agyAcpCompactedTurn && binding?.scope === scope && binding.phase === "ready" && binding.id) {
        rotation = compactedContinuation(parsed, binding.cursor, store.principalSecret, summaryScope, store.hasSummary);
        if (rotation) input = parsed;
      }
    } catch {
      await cleanup(workspace);
      emit(sessionFailure("agy_acp_session_store", "The stored ACP session could not be read."));
      return;
    }
    // A simultaneous creation must not receive these archived chunks on its session.
    if (history && binding) {
      await cleanup(workspace);
      emit(sessionFailure("agy_acp_session_conflict", "Another request has already reserved this ACP import."));
      return;
    }
    if (!binding && !firstTurn && !summary && !history) {
      await cleanup(workspace);
      emit(sessionFailure("agy_acp_session_unbound", "No saved ACP session exists for this thread. Only a fresh user turn can create one."));
      return;
    }
    if (!input || (binding && (binding.scope !== scope || binding.phase !== "ready" || !binding.id))) {
      await cleanup(workspace);
      emit(sessionFailure("agy_acp_session_conflict", "Cannot continue this ACP session with the current history, account, or pending turn. To start over, explicitly open a new conversation with a new thread ID."));
      return;
    }
    // Fit only the selected outbound suffix; the verified archive and SQLite cursor
    // must remain tied to the original request, even on missing-session rebuild.
    let promptInput: OcxParsedRequest;
    try {
      promptInput = await fitImages(history?.current ?? input, incoming.abortSignal, { workBudget: createAcpImageWorkBudget() });
    } catch (error) {
      await cleanup(workspace);
      if (!incoming.abortSignal?.aborted) {
        emit(invalidRequest("unsupported_input_modality", error instanceof UnsupportedAcpMedia ? error.message : "The inline images could not be prepared for the ACP prompt."));
      }
      return;
    }
    if (incoming.abortSignal?.aborted || !currentAuthority(parsed)) {
      await cleanup(workspace);
      if (!incoming.abortSignal?.aborted) emit(lostAuthority());
      return;
    }
    let rotationFrom = rotation ? binding?.id ?? undefined : undefined;
    if (binding?.id) {
      let acquired: boolean;
      try { acquired = store.prepare(key, binding.id, binding.cursor, lease); } catch {
        await cleanup(workspace);
        emit(sessionFailure("agy_acp_session_store", "The stored ACP session could not be reserved for resume."));
        return;
      }
      if (!acquired) {
        await cleanup(workspace);
        emit(sessionFailure("agy_acp_session_conflict", "Another request already changed this ACP session."));
        return;
      }
    }
    // Image fitting can wait for a decoder while the selected profile or CLI changes.
    if (agyCatalogSelection()?.authority !== profileScope) {
      await cleanup(workspace);
      emit(sessionFailure("agy_acp_session_conflict", "The selected Antigravity account changed during startup. No prompt was sent."));
      return;
    }
    if (readAgyExecutable(turn.executable.path)?.identity !== turn.executable.identity) {
      await cleanup(workspace);
      emit(failure("agy_acp_unavailable", "the Antigravity CLI changed during startup"));
      return;
    }
    let child: AgyAcpChild;
    try {
      child = spawnChild(turn.executable.path, [...AGY_ACP_ARGS, ...profile.args], { cwd: workspace.dir, env: { ...agyAcpNetworkEnv(workspace, provider), ...profile.env } });
    } catch (err) {
      await cleanup(workspace);
      if (err instanceof InvalidProviderEgressError) {
        emit(invalidRequest("agy_acp_invalid_proxy", "The Antigravity ACP provider has an invalid proxy or noProxy setting."));
        return;
      }
      emit(failure("agy_acp_unavailable", AGY_INSTALL_HINT));
      return;
    }

    type SessionRead = "session/resume" | "session/load";
    type Pending = "initialize" | "session/new" | SessionRead | "set_model" | "set_thought" | "history" | "prompt";
    const outstanding = new Map<JsonRpcId, Pending>();
    let nextId = 1;
    let settled = false;
    let spawnFailed = false;
    let sessionId: string | undefined;
    let resumeId = rotation ? undefined : binding?.id ?? undefined;
    let canResume = false;
    let canLoad = false;
    let answer = "";
    let nativeReadPermissionCancelled = false;
    let resumeConfig: unknown;
    let systemPromptMode: AcpSystemPromptMode | undefined;
    let allowsImage = false;
    let descriptionAbort: AbortController | undefined;
    let state: AcpConfigOption[] = [];
    let target: AcpSelectValue | undefined;
    const { stdin, stdout, stderr } = child;
    let modelSetterPending = false;
    let prompting = false;
    let sendOrdinal = 0;
    let corruptedDuringCleanup = false;
    let historyIndex = 0;
    let historyInFlight = false;
    let historyAnswer = "";
    let contextUsage: { used: number; size: number } | undefined;
    let lastImportUsage = 0;
    let importedPrompt: AcpPromptBlock[] | undefined;
    let usage: OcxUsage | undefined;
    let importedUsage: OcxUsage | undefined;
    let allImportUsageReported = true;
    const pendingTools = new Map<string, NonNullable<ReturnType<typeof tools.capture>>>();
    let pendingToolSettleScheduled = false;
    let toolDrainTimer: ReturnType<typeof setTimeout> | undefined;
    const permissionCancelledCalls = new Set<string>();
    const rejectedToolCalls = new Set<string>();
    type DeferredPromptOutcome =
      | { kind: "done"; stopReason?: Extract<ReturnType<typeof acpTerminal>, { kind: "done" }>["stopReason"]; usage?: OcxUsage }
      | { kind: "cancelled" };
    let deferredPromptOutcome: DeferredPromptOutcome | undefined;
    let sawFrame = false;
    let buffer = "";
    let totalBytes = 0;
    const output = new AcpTurnOutput(emitOutput);
    const quotaBanner = new AcpQuotaBannerGate(text => output.push("text_delta", text));
    const invalidEnvelope = new AcpInvalidArgumentGate(text => quotaBanner.pushText(text));
    let resolveTurn!: () => void;
    let rejectTurn!: (error: unknown) => void;
    const finished = new Promise<void>((resolve, reject) => { resolveTurn = resolve; rejectTurn = reject; });

    const send = (frame: Record<string, unknown>): void => {
      if (stdin && !stdin.destroyed) stdin.write(`${JSON.stringify(frame)}\n`);
    };
    const request = (kind: Pending, build: (id: JsonRpcId) => Record<string, unknown>): void => {
      const id = nextId++;
      outstanding.set(id, kind);
      send(build(id));
    };

    const turnTimer = setTimeout(() => finish(failure("agy_acp_protocol", "timed out")), turnTimeoutMs);
    const onAbort = (): void => {
      if (sessionId && prompting) send(sessionCancelFrame(sessionId));
      finish(undefined, true);
    };

    /** Settle once: reap the child before publishing the terminal event. */
    function finish(terminal: AdapterEvent | undefined, aborted = false, refusal?: { error: unknown }, acknowledgedFailure = false): void {
      if (settled) return;
      // The archive has changed the native session, but the user prompt has not been dispatched.
      // A transient-looking transport error here must not request an automatic replay.
      if (history && sendOrdinal > 0 && sendOrdinal <= history.chunks.length && terminal?.type === "error") {
        terminal = terminal.code === "agy_acp_history_too_large" ? { ...terminal, retryable: false } : historyRejected();
      }
      settled = true;
      descriptionAbort?.abort();
      clearTimeout(turnTimer);
      clearTimeout(toolDrainTimer);
      incoming.abortSignal?.removeEventListener("abort", onAbort);
      const reaped = cleanup(workspace, spawnFailed ? undefined : child).catch(error => {
        // The reaper warns and retains the workspace. Keep an existing dispatch refusal.
        if (!refusal || !(error instanceof AgyAcpCleanupError)) throw error;
      });
      try { stdout?.destroy(); } catch { /* already closed */ }
      void reaped.finally(() => {
        if (!aborted && !incoming.abortSignal?.aborted && terminal && currentAuthority(parsed)) {
          invalidEnvelope.flush();
          if (terminal.type !== "error" || terminal.code !== AGY_ACP_QUOTA_EXHAUSTED_CODE) quotaBanner.flush();
          output.flush();
        }
      }).then(() => {
        if (!aborted && !incoming.abortSignal?.aborted && terminal) {
          if (!currentAuthority(parsed)) { emit(lostAuthority()); resolveTurn(); return; }
          let result = terminal;
          const nativeReadDenied = nativeReadPermissionCancelled && !answer.trim() && ((terminal.type === "done" && !terminal.stopReason)
            || (terminal.type === "error" && terminal.code === "agy_acp_cancelled"));
          if (nativeReadDenied) {
            const measured = ("usage" in terminal ? terminal.usage : undefined) ?? finalPromptUsage();
            result = { type: "error", status: 502, errorType: "upstream_error", retryable: false,
              code: "agy_acp_native_read_denied", ...(measured ? { usage: measured } : {}),
              message: "Antigravity requested a native file read and stopped after permission was declined. "
                + (tools.hasHostRead ? 'Retry using the client read tool on the "opencodex" MCP server.'
                  : "No client read tool is available for this turn.") };
            acknowledgedFailure = true;
          } else if (terminal.type === "done" && terminal.stopReason !== "tool_use" && tools.required) {
            // Preserve the missing-tool failure and its original session settlement policy.
            result = terminal = failure("agy_acp_protocol", "required client tool was not called");
            acknowledgedFailure = true;
          }
          if (corruptedDuringCleanup) {
            // Keep the dispatched lease uncertain and withhold any pending tool handoff.
            result = { ...failure("agy_acp_harness_failed"), retryable: false };
          } else if (summary && result.type === "done") {
            const text = answer.trim();
            if (!text || Buffer.byteLength(text) > MAX_SUMMARY_TEXT_BYTES || result.stopReason === "max_tokens") {
              result = failure("agy_acp_protocol", "the CLI did not return a complete text summary");
            } else {
              try {
                store.recordSummary(scopedSummaryDigest(store.principalSecret, summaryScope, "answer", text));
                emit({ type: "text_delta", text: answer });
              } catch {
                result = sessionFailure("agy_acp_session_store", "The summary could not be verified for continuation.");
              }
            }
          } else if (!summary && (terminal.type === "done" || acknowledgedFailure) && sessionId
            && (!rotationFrom || terminal.type === "done" || nativeReadDenied)) {
            // A confirmed stop after our permission denial can commit the replacement without a successful answer.
            const batch = terminal.type === "done" && terminal.stopReason === "tool_use" ? [...pendingTools.values()] : [];
            // Apply serial choice after reconciling failures, before persisting or emitting any IDs.
            if (parsed.options.parallelToolCalls === false && batch.length > 1) batch.length = 1;
            try {
              const bindings = batch.map(tool => ({ host: tool.hostId, native: tool.id }));
              const cursor = sessionCursor(parsed.context.messages, answer,
                bindings.length > 1 ? bindings : bindings[0], acknowledgedFailure);
              const saved = rotationFrom ? store.settleRotation(key, lease, rotationFrom, sessionId, cursor, history ? "sending" : "preparing")
                : store.settlePrompt(key, lease, cursor);
              if (!saved) throw new Error("session changed");
              for (const tool of batch) for (const event of tool.events) emit(event);
            } catch {
              result = sessionFailure("agy_acp_session_store", "The ACP session ID was retained, but turn state could not be saved.");
            }
          }
          emit(result);
        }
        if (refusal) rejectTurn(refusal.error);
        else resolveTurn();
      }).catch(rejectTurn);
    }
    const fail = (code: AcpFailureCode, detail?: string): void => finish(failure(code, detail));

    function emitOutput(type: "text_delta" | "thinking_delta", text: string): void {
      if (!text) return;
      if (type === "text_delta") answer += text;
      if (!summary) emit(type === "text_delta" ? { type, text } : { type, thinking: text });
      else if (!settled) {
        if (Buffer.byteLength(answer) > MAX_SUMMARY_TEXT_BYTES) fail("agy_acp_protocol", "the CLI returned a summary over the text limit");
        else emit({ type: "heartbeat" });
      }
    }

    /** During generation a lost proof cancels the prompt; before it, the prompt is never sent. */
    function checkSelectedModel(): boolean {
      const proof = proveModel(state, modelSetterPending ? "pending" : "selected", requested);
      if (proof.ok) return true;
      if (prompting) {
        if (sessionId) send(sessionCancelFrame(sessionId));
        fail("agy_acp_model_switched");
      } else {
        fail("agy_acp_model_unproven");
      }
      return false;
    }

    function adoptState(raw: unknown): boolean {
      const parsedState = parseConfigOptions(raw);
      if (!parsedState) { fail(prompting ? "agy_acp_model_switched" : "agy_acp_model_unproven"); return false; }
      state = parsedState;
      return true;
    }

    let fixedThinking = false;
    const hasThoughtOption = () => state.some(option => option.id === "thought_level" || option.category === "thought_level");

    function afterModelSelected(): void {
      if (!checkSelectedModel()) return;
      if (thoughtWanted) {
        const found = findSelector(state, "thought_level");
        if (!found.ok) {
          // Codex can send its global effort even when model/list has an empty ladder.
          if (!hasThoughtOption()) {
            fixedThinking = true;
            sendPrompt();
            return;
          }
          finish(invalidRequest("agy_acp_effort_not_offered", "This Antigravity CLI offers no thinking level selector."));
          return;
        }
        const match = matchValue(found.selector.values, thoughtWanted);
        if (!match.ok) {
          finish(invalidRequest("agy_acp_effort_not_offered", "The requested reasoning effort is not offered by this Antigravity CLI."));
          return;
        }
        if (currentSelection(found.selector)?.value !== match.value.value) {
          request("set_thought", id => setConfigOptionFrame(id, sessionId!, found.selector.id, match.value.value));
          return;
        }
      }
      sendPrompt();
    }

    function checkSelectedThinking(): boolean {
      if (!thoughtWanted || (fixedThinking && !hasThoughtOption())) return true;
      const thought = findSelector(state, "thought_level");
      if (thought.ok) {
        const desired = matchValue(thought.selector.values, thoughtWanted);
        if (desired.ok && currentSelection(thought.selector)?.value === desired.value.value) return true;
      }
      fail("agy_acp_protocol", "thinking level not acknowledged");
      return false;
    }

    function currentPrompt(): AcpPromptBlock[] {
      const prompt = acpPromptBlocks(promptInput, !!resumeId || !systemPromptMode,
        resumeId ? `${AGY_IDLE_RESUME_CLARIFICATION}\n${tools.instruction}` : tools.instruction,
        !!resumeId || !!summary || rotation || !!history,
        summary || rotation ? MAX_SUMMARY_PROMPT_BYTES : undefined,
        stats => debugProviderDiagnostic("agy-acp", "prompt-budget", { ...stats }));
      if (!allowsImage && prompt.some(block => block.type === "image")) throw new UnsupportedAcpMedia("This ACP session did not advertise image input.");
      return prompt;
    }

    function sendPrompt(): void {
      if (settled || !checkSelectedModel() || !checkSelectedThinking()) return;
      const refuse = (error: unknown): void => finish(undefined, false, { error });
      const archive = !!history && historyIndex < history.chunks.length;
      try {
        const prompt = archive ? agyHistoryChunkPrompt(history!, historyIndex) : importedPrompt ?? currentPrompt();
        if (history && !archive && (!contextUsage || contextUsage.used + Buffer.byteLength(JSON.stringify(prompt)) + 8192 >= contextUsage.size * 0.8)) {
          return finish(invalidRequest("agy_acp_history_too_large", "The imported history leaves too little active context for the current prompt. The current prompt was not sent."));
        }
        const promptId = nextId++;
        const promptLine = `${JSON.stringify(sessionPromptFrame(promptId, sessionId!, prompt))}\n`;
        if (Buffer.byteLength(promptLine, "utf8") > MAX_ACP_LINE_BYTES) {
          return finish(invalidRequest("unsupported_input_modality", "The ACP prompt exceeds the maximum frame size."));
        }
        const decision = incoming.sendBudget?.reserveDispatch({ sendClass: "transient", targetKey: AGY_ACP_IDENTITY_URL });
        if (decision && !decision.allowed) return refuse(new SendBudgetExhaustedError());
        const permit = decision?.permit;
        const dispatch = async (): Promise<void> => {
          try {
            // Let the current stdout callback apply all decoded config updates before spending the permit.
            await Promise.resolve();
            if (settled) return;
            if (incoming.abortSignal?.aborted) return onAbort();
            if (!checkSelectedModel() || !checkSelectedThinking()) return;
            if (!stdin || stdin.destroyed || stdin.writableEnded) return fail("agy_acp_protocol", "prompt pipe closed");
            if (!currentAuthority(parsed)) return finish(lostAuthority());
            incoming.beforePhysicalSend?.();
            if (permit && !permit.use()) return refuse(new SendBudgetExhaustedError());
            try {
              if (sendOrdinal === 0 && !summary && !rotation && !store.beginPrompt(key, lease)) {
                return finish(sessionFailure("agy_acp_session_conflict", "Another request changed the ACP session before this turn was sent."));
              }
            } catch {
              return finish(sessionFailure("agy_acp_session_store", "The ACP session could not be marked active. No prompt was sent."));
            }
            prompting = true;
            historyInFlight = archive;
            if (archive) { historyAnswer = ""; contextUsage = undefined; }
            sendOrdinal++;
            incoming.onPhysicalSend?.({ ordinal: sendOrdinal });
            outstanding.set(promptId, archive ? "history" : "prompt");
            stdin.write(promptLine);
            if (archive) emit({ type: "heartbeat", replayUnsafe: true });
          } catch (error) {
            refuse(error);
          }
        };
        const sending = permit?.execute ? permit.execute(dispatch) : dispatch();
        void sending.catch(refuse).finally(() => permit?.release());
      } catch (error) {
        if (error instanceof AcpPromptTooLarge) return finish(summary ? summaryContextExceeded() : invalidRequest("agy_acp_input_too_large", error.message));
        if (error instanceof UnsupportedAcpMedia) return finish(invalidRequest("unsupported_input_modality", error.message));
        refuse(error);
      }
    }

    function newSession(): void {
      if (incoming.abortSignal?.aborted) return onAbort();
      if (!firstTurn && !summary && !rotation && !history) return finish(sessionFailure("agy_acp_session_unbound", "Only a fresh user turn or a verified summary can create an ACP session."));
      try {
        const reserved = summary
          ? store.reserveSummary(scopedSummaryDigest(store.principalSecret, summaryScope, "input", summary))
          : rotationFrom && binding?.cursor ? store.reserveRotation(key, rotationFrom, binding.cursor, lease)
            : store.reserveCreation(key, scope, lease);
        if (!reserved) {
          return finish(sessionFailure("agy_acp_session_conflict", "This ACP request already has a session or a pending creation."));
        }
      } catch {
        return finish(sessionFailure("agy_acp_session_store", "The ACP session could not be reserved. No session was created."));
      }
      // The system prompt can survive session/resume; keep changing catalogs in session/prompt.
      const system = [acpSystemText(parsed), CLIENT_TOOL_RESTRICTION].filter(Boolean).join("\n\n");
      request("session/new", id => sessionNewFrame(id, workspace.dir, systemPromptMode ? system : undefined, tools.servers, systemPromptMode, turn.version, true));
    }

    let restoreAttempted = false;
    function readSession(method: SessionRead): void {
      restoreAttempted = true;
      resumeConfig = undefined;
      request(method, id => sessionResumeFrame(id, resumeId!, workspace.dir, tools.servers, turn.version, method, true));
    }

    function rebuildMissingSession(): boolean {
      // Admission comes from an explicit interactive turn. The bound-session proof and lease
      // have already been checked, and this turn has not dispatched a prompt.
      if (!canResume || !historyAdmitted || !input || !binding || !resumeId || sendOrdinal !== 0
        || !canRebuildAgyHistory(input, binding.cursor)) return false;
      try {
        const candidate = prepareAgyHistoryImport(parsed, historyAdmitted);
        if (!candidate) return false;
        if (candidate.hasImages && !allowsImage) {
          finish(invalidRequest("agy_acp_history_unsupported", "This Antigravity CLI did not advertise image input. The historical images were not imported."));
          return true;
        }
        const sends = candidate.chunks.length + 1;
        incoming.fundAgyHistoryImport?.(sends);
        if (incoming.sendBudget && incoming.sendBudget.remainingBaseSends(sends) < sends) {
          finish(undefined, false, { error: new SendBudgetExhaustedError() });
          return true;
        }
        history = candidate;
      } catch (error) {
        if (!(error instanceof AgyHistoryImportError)) throw error;
        finish(invalidRequest(error.code, error.message));
        return true;
      }
      rotationFrom = resumeId;
      resumeId = undefined;
      // The verified suffix is exactly one user message. Keep its outgoing image
      // projection, if any; the archive and persisted cursor use the original messages.
      openInitializedSession();
      return true;
    }

    function openInitializedSession(): void {
      if (settled) return;
      if (incoming.abortSignal?.aborted) return onAbort();
      if (!currentAuthority(parsed)) return finish(lostAuthority());
      if (history) {
        // Validate the last message before sending any of the archive.
        try {
          importedPrompt = currentPrompt();
          if (Buffer.byteLength(JSON.stringify(importedPrompt)) + 1024 > MAX_ACP_LINE_BYTES) throw new UnsupportedAcpMedia("The ACP prompt exceeds the maximum frame size.");
        } catch (error) {
          if (error instanceof AcpPromptTooLarge) return finish(invalidRequest("agy_acp_input_too_large", error.message));
          if (error instanceof UnsupportedAcpMedia) return finish(invalidRequest("unsupported_input_modality", error.message));
          throw error;
        }
      }
      if (!resumeId) return newSession();
      if (canResume) return readSession("session/resume");
      if (canLoad) return readSession("session/load");
      finish(sessionFailure("agy_acp_session_resume_failed", "This Antigravity CLI does not support resuming or loading the stored session."));
    }

    function finalPromptUsage(): OcxUsage | undefined {
      return history && usage && importedUsage && allImportUsageReported ? addAcpMeasuredUsage(importedUsage, usage) : usage;
    }

    function quarantine(): void {
      // Keep the lease blocked across restarts even on corruption before dispatch.
      // A dispatched prompt already holds a non-releasable sending lease.
      // A later stderr line can reveal corruption after finish() but before lease cleanup.
      if (!turn.canQuarantine || summary || rotationFrom || sendOrdinal || (!restoreAttempted && !sessionId)) return;
      turn.canQuarantine = false;
      turn.quarantinePending = true;
      // A crash during SQLite's busy wait must not leave a releasable preparation.
      try { store.markQuarantine(lease); } catch { /* still attempt the durable transition */ }
      try {
        if (store.beginPrompt(key, lease)) {
          turn.quarantinePending = false;
          store.clearQuarantineMarker(lease);
        }
      } catch { /* retry during cleanup */ }
      if (turn.quarantinePending) {
        finish(sessionFailure("agy_acp_session_store", "Could not quarantine the ACP session."));
      }
    }

    function onReply(kind: Pending, result: unknown, error: AcpReplyError | undefined): void {
      if (error) {
        if (error.code === ACP_AUTH_REQUIRED || error.signInRequired) return fail("agy_login_required");
        if (error.recovery?.retireSession) {
          quarantine();
          return finish({ ...failure("agy_acp_protocol", "corrupted thinking signature"), retryable: false });
        }
        if (error.recovery?.kind === "quota_exhausted") return finish(quotaExhausted(error.recovery.resetAt));
        if (error.recovery?.kind === "transient_transport_drop") {
          return finish({ ...failure("agy_acp_protocol", "transient transport drop"), retryable: false });
        }
        if (kind === "session/resume" || kind === "session/load") {
          const why = resumeId ? sessionReadFailure(error, resumeId) : undefined;
          if (kind === "session/resume" && canLoad && why) return readSession("session/load");
          if (why === "missing" && rebuildMissingSession()) return;
          return finish(sessionFailure("agy_acp_session_resume_failed", "Antigravity could not restore the stored session. No replacement session was created."));
        }
        const code = typeof error.code === "number" && Number.isSafeInteger(error.code) ? error.code : undefined;
        return fail("agy_acp_protocol", `${kind} failed${code !== undefined ? `, code ${code}` : ""}`);
      }
      const r = result && typeof result === "object" ? result as Record<string, unknown> : {};
      if (kind === "initialize") {
        if (r.protocolVersion !== 1) return fail("agy_acp_protocol", "initialize: unsupported protocol version");
        const caps = r.agentCapabilities as { loadSession?: unknown; promptCapabilities?: { image?: boolean }; sessionCapabilities?: { systemPrompt?: unknown; resume?: unknown } } | undefined;
        allowsImage = caps?.promptCapabilities?.image === true;
        systemPromptMode = detectAcpSystemPromptMode(caps);
        const resume = caps?.sessionCapabilities?.resume;
        canResume = resume === true || (!!resume && typeof resume === "object" && !Array.isArray(resume));
        canLoad = caps?.loadSession === true;
        if (history && !canResume) return finish(historyRejected());
        if (history?.hasImages && !allowsImage) return finish(invalidRequest("agy_acp_history_unsupported",
          "This Antigravity CLI did not advertise image input. The historical images were not imported."));
        if (resumeId && !canResume && !canLoad) return openInitializedSession();
        const describe = incoming.describeAgyPromptImages;
        if (!allowsImage && describe) {
          try {
            const hasImage = promptInput.context.messages.some(message => {
              if (message.role !== "user" && message.role !== "toolResult") return false;
              const { content } = message;
              return Array.isArray(content) && content.some(part => part.type === "image");
            });
            if (hasImage) {
              descriptionAbort = new AbortController();
              void describe(promptInput, descriptionAbort.signal).then(projected => {
                if (settled) return;
                if (!projected) return finish(invalidRequest("unsupported_input_modality", "This ACP session did not advertise image input and no complete image description is available."));
                promptInput = projected;
                openInitializedSession();
              }).catch(error => finish(undefined, false, { error }));
              return;
            }
          } catch (error) {
            return finish(undefined, false, { error });
          }
        }
        return openInitializedSession();
      }
      if (kind === "session/new" || kind === "session/resume" || kind === "session/load") {
        const initialState = parseConfigOptions(r.configOptions ?? (kind !== "session/new" ? resumeConfig : undefined));
        if (kind !== "session/new") {
          const wrongId = kind === "session/load" ? r.sessionId !== resumeId : r.sessionId !== undefined && r.sessionId !== resumeId;
          if (!resumeId || wrongId || !initialState) {
            return finish(sessionFailure("agy_acp_session_resume_failed", "Antigravity did not confirm the stored session and its configuration."));
          }
          sessionId = resumeId;
        } else {
          if (typeof r.sessionId !== "string" || !r.sessionId) return fail("agy_acp_protocol", "session/new: no session");
          sessionId = r.sessionId;
          try {
            if (rotationFrom) {
              if (sessionId === rotationFrom || !store.bindRotation(key, rotationFrom, lease, sessionId)) throw new Error("session changed");
            } else if (!summary && !store.bind(key, lease, sessionId)) throw new Error("session changed");
          } catch {
            return finish(sessionFailure("agy_acp_session_store", "The new ACP session could not be saved. No prompt was sent and creation will not be retried automatically."));
          }
        }
        if (!initialState) return fail("agy_acp_unsupported_selection");
        state = initialState;
        const proof = proveModel(state, "initial", requested);
        if (!proof.ok) {
          if (proof.reason === "no_selector" || proof.reason === "ambiguous_selector") return fail("agy_acp_unsupported_selection");
          if (proof.reason === "requested_not_offered" || proof.reason === "requested_ambiguous") {
            return finish(invalidRequest("agy_acp_model_not_offered", "The requested model is not offered by this Antigravity CLI."));
          }
          return fail("agy_acp_model_unproven");
        }
        target = proof.target;
        if (currentSelection(proof.selector)?.value !== target!.value) {
          modelSetterPending = true;
          request("set_model", id => setConfigOptionFrame(id, sessionId!, proof.selector.id, target!.value));
          return;
        }
        return afterModelSelected();
      }
      if (kind === "set_model") {
        modelSetterPending = false;
        if (!adoptState(r.configOptions)) return;
        return afterModelSelected();
      }
      if (kind === "set_thought") {
        if (!adoptState(r.configOptions)) return;
        return sendPrompt();
      }
      if (kind === "history") {
        if (r.stopReason !== "end_turn" || historyAnswer.trim() !== AGY_IMPORT_ACK || !contextUsage
          || contextUsage.used <= lastImportUsage || contextUsage.used >= contextUsage.size * 0.8) return finish(historyRejected());
        lastImportUsage = contextUsage.used;
        const measured = mapAcpUsage(r.usage);
        if (!measured) allImportUsageReported = false;
        else importedUsage = addAcpMeasuredUsage(importedUsage, measured);
        historyIndex++;
        historyInFlight = false;
        prompting = false;
        emit({ type: "heartbeat" });
        sendPrompt();
        return;
      }
      // prompt
      usage = mapAcpUsage(r.usage) ?? usage;
      const finalUsage = finalPromptUsage();
      const terminal = acpTerminal(r.stopReason, incoming.abortSignal?.aborted === true);
      if (terminal.kind === "aborted") return finish(undefined, true);
      if (terminal.kind === "error") {
        // agy can acknowledge our cancelled permission in the same read as its captured call.
        if (terminal.code === "agy_acp_cancelled" && (permissionCancelledCalls.size || toolDrainTimer)) {
          deferredPromptOutcome = { kind: "cancelled" };
          return schedulePendingToolSettle();
        }
        return finish(failure(terminal.code), false, undefined,
          terminal.code === "agy_acp_turn_limit" || terminal.code === "agy_acp_cancelled");
      }
      if (terminal.kind === "refusal") return finish({ type: "incomplete", reason: "content_filter", retryable: false, usage: finalUsage }, false, undefined, true);
      if (pendingTools.size) {
        deferredPromptOutcome = { kind: "done", stopReason: terminal.stopReason, usage: finalUsage };
        return schedulePendingToolSettle();
      }
      if (!terminal.stopReason) {
        if (invalidEnvelope.finish()) return finish(invalidRequest("agy_acp_upstream_invalid_argument", "Antigravity CLI (ACP) reported an invalid upstream request."), false, undefined, true);
        if (quotaBanner.finishAsQuotaExhausted()) return finish(quotaExhausted(), false, undefined, true);
      }
      finish({ type: "done", ...(finalUsage ? { usage: finalUsage } : {}), ...(terminal.stopReason ? { stopReason: terminal.stopReason } : {}) });
    }

    function finishToolDrain(): void {
      if (settled || incoming.abortSignal?.aborted) return;
      if (!currentAuthority(parsed)) return finish(lostAuthority());
      if (!pendingTools.size) return fail("agy_acp_cancelled");
      if (!checkSelectedModel() || !checkSelectedThinking()) return;
      finish({ type: "done", stopReason: "tool_use", endTurn: false, usage: finalPromptUsage() });
    }

    function schedulePendingToolSettle(): void {
      if (pendingToolSettleScheduled) return;
      pendingToolSettleScheduled = true;
      queueMicrotask(() => {
        pendingToolSettleScheduled = false;
        if (settled || incoming.abortSignal?.aborted) return;
        if (pendingTools.size) {
          if (deferredPromptOutcome) return finishToolDrain();
          // A single model step can span multiple pipe reads. Stop generation and
          // collect announced siblings through the prompt reply, never indefinitely.
          if (!toolDrainTimer && sessionId) {
            toolDrainTimer = setTimeout(finishToolDrain, 750);
            send(sessionCancelFrame(sessionId));
          }
          return;
        }
        const deferred = deferredPromptOutcome;
        deferredPromptOutcome = undefined;
        if (!deferred) return;
        if (deferred.kind === "cancelled") return finish(failure("agy_acp_cancelled"), false, undefined, true);
        finish({ type: "done", ...(deferred.usage ? { usage: deferred.usage } : {}), ...(deferred.stopReason ? { stopReason: deferred.stopReason } : {}) });
      });
    }

    function captureClientCall(call: unknown, permission = false): boolean {
      if (!prompting || settled || incoming.abortSignal?.aborted) return false;
      const record = call && typeof call === "object" ? call as Record<string, unknown> : undefined;
      const id = typeof record?.toolCallId === "string" ? record.toolCallId : undefined;
      const status = record?.status;
      if (id) {
        const cancelledByUs = permissionCancelledCalls.has(id) || (toolDrainTimer && pendingTools.has(id));
        if (status === "failed" || (status === "cancelled" && !cancelledByUs)) {
          rejectedToolCalls.add(id);
          permissionCancelledCalls.delete(id);
          pendingTools.delete(id);
          return true;
        }
        if (rejectedToolCalls.has(id)) return true;
      }
      if (deferredPromptOutcome) return false;
      const captured = tools.capture(call);
      if (!captured || !checkSelectedModel()) return false;
      if (permission) permissionCancelledCalls.add(captured.id);
      if (pendingTools.has(captured.id)) return true;
      invalidEnvelope.flush();
      quotaBanner.onNonTextActivity();
      pendingTools.set(captured.id, captured);
      schedulePendingToolSettle();
      return true;
    }

    function handle(raw: unknown): void {
      if (!currentAuthority(parsed)) return finish(lostAuthority());
      const frame = classifyFrame(raw);
      if (frame.kind === "invalid") return fail("agy_acp_protocol", "malformed frame");
      if (frame.kind === "request") {
        const params = frame.params as { sessionId?: unknown; toolCall?: unknown } | undefined;
        send(frame.method === "session/request_permission" ? permissionCancelledFrame(frame.id) : methodNotFoundFrame(frame.id));
        if (historyInFlight) {
          if (sessionId) send(sessionCancelFrame(sessionId));
          return finish(historyRejected());
        }
        if (frame.method === "session/request_permission" && sessionId && params?.sessionId === sessionId) {
          const call = params.toolCall as { name?: unknown } | undefined;
          if (prompting && call?.name === "read_file") nativeReadPermissionCancelled = true;
          captureClientCall(call, true);
        }
        return;
      }
      if (frame.kind === "response") {
        const kind = outstanding.get(frame.id);
        if (!kind) return fail("agy_acp_protocol", "unexpected reply");
        outstanding.delete(frame.id);
        return onReply(kind, frame.result, frame.error);
      }
      if (frame.method !== "session/update") return;
      const params = frame.params as { sessionId?: unknown; update?: Record<string, unknown> } | undefined;
      // Some agents advertise the restored selector in a notification before the resume reply.
      // Ignore all history/output notifications during setup; they do not belong to this turn.
      if (!sessionId && resumeId && params?.sessionId === resumeId && params.update?.sessionUpdate === "config_option_update") {
        resumeConfig = params.update.configOptions;
      }
      if (!sessionId || params?.sessionId !== sessionId) return;
      const update = params.update;
      if (!update || typeof update !== "object") return;
      if (update.sessionUpdate === "config_option_update") {
        if (!adoptState(update.configOptions)) return;
        if (target && !checkSelectedModel()) return;
        if (prompting) emit({ type: "heartbeat" });
        return;
      }
      if (!prompting) return;
      const kind = update.sessionUpdate;
      if (historyInFlight) {
        if (kind === "tool_call" || kind === "tool_call_update" || kind === "session_compaction"
          || (kind === "session_notice" && /compact|checkpoint/i.test(JSON.stringify(update)))) {
          if (sessionId) send(sessionCancelFrame(sessionId));
          return finish(historyRejected());
        }
        if (kind === "usage_update" && typeof update.used === "number" && typeof update.size === "number"
          && Number.isSafeInteger(update.used) && Number.isSafeInteger(update.size) && update.used > 0 && update.size > update.used) {
          contextUsage = { used: update.used, size: update.size };
        }
        for (const event of acpUpdateToEvents(update)) {
          if (event.type === "text_delta") {
            historyAnswer += event.text;
            if (historyAnswer.length > 256) {
              if (sessionId) send(sessionCancelFrame(sessionId));
              return finish(historyRejected());
            }
          }
        }
        emit({ type: "heartbeat" });
        return;
      }
      if (kind === "usage_update") {
        // Do not add an absolute context size to the measured sends in a segmented import.
        usage = (history ? mapAcpUsage(update.usage) : mapAcpUsageUpdate(update, usage)) ?? usage;
        emit({ type: "heartbeat" });
        return;
      }
      if (kind === "tool_call" || kind === "tool_call_update") {
        invalidEnvelope.flush();
        quotaBanner.onNonTextActivity();
        if (captureClientCall(update)) return;
      }
      for (const event of acpUpdateToEvents(update)) {
        if (event.type !== "text_delta" && event.type !== "thinking_delta") {
          emit(event);
          continue;
        }
        // Pi never receives summary reasoning; only its visible checkpoint text can disprove a bare error.
        if (!summary && event.type === "thinking_delta") {
          invalidEnvelope.flush();
          quotaBanner.onNonTextActivity();
        }
        const forwarded = event.type === "text_delta" ? invalidEnvelope.pushText(event.text)
          : output.push(event.type, event.thinking);
        if (!forwarded) emit({ type: "heartbeat" });
      }
    }

    function flush(rawLine: string): void {
      if (Buffer.byteLength(rawLine, "utf8") > MAX_ACP_LINE_BYTES) return fail("agy_acp_protocol", "frame over the line limit");
      const line = rawLine.trim();
      if (!line || settled) return;
      let parsedFrame: unknown;
      try { parsedFrame = JSON.parse(line); } catch {
        // Banner text before the first frame is tolerated; after it, a bad line is corruption.
        if (sawFrame || line.startsWith("{")) fail("agy_acp_protocol", "malformed frame");
        return;
      }
      sawFrame = true;
      try {
        handle(parsedFrame);
      } catch {
        fail("agy_acp_protocol", "malformed frame");
      }
    }

    incoming.abortSignal?.addEventListener("abort", onAbort, { once: true });
    child.on("error", (error: NodeJS.ErrnoException) => {
      spawnFailed = agySpawnCreatedNoProcess(child, error);
      fail("agy_acp_unavailable", AGY_INSTALL_HINT);
    });
    child.on("close", (code: number | null) => {
      if (settled) return;
      flush(buffer);
      buffer = "";
      if (settled) return;
      if (!stdin || !stdout || !stderr) return fail("agy_acp_unavailable", AGY_INSTALL_HINT);
      fail("agy_acp_protocol", `exited before answering${typeof code === "number" ? `, exit code ${code}` : ""}`);
    });
    if (!stdin || !stdout || !stderr) return finished; // Bun can report spawn errors asynchronously.
    stdin.on("error", () => {});
    // Recognize fixed harness failures, but do not retain or forward stderr.
    stderr.on("data", createHarnessFailureScanner(action => {
      if (action === "fail_and_retire") {
        if (settled && sendOrdinal > 0) corruptedDuringCleanup = true;
        else quarantine();
      }
      finish({ ...failure("agy_acp_harness_failed"), retryable: false });
    }));
    stdout.setEncoding("utf8");
    stdout.on("data", (chunk: string) => {
      if (settled) return;
      totalBytes += Buffer.byteLength(chunk, "utf8");
      if (totalBytes > MAX_ACP_TOTAL_BYTES) return fail("agy_acp_protocol", "output over the turn limit");
      buffer += chunk;
      let index: number;
      while ((index = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 1);
        flush(line);
        if (settled) return;
      }
      if (Buffer.byteLength(buffer, "utf8") > MAX_ACP_LINE_BYTES) fail("agy_acp_protocol", "frame over the line limit");
    });
    stdout.on("end", () => {
      const tail = buffer;
      buffer = "";
      flush(tail);
      if (!settled) fail("agy_acp_protocol", "stdout ended before answering");
    });

    if (incoming.abortSignal?.aborted) onAbort();
    else request("initialize", id => initializeFrame(id, deps.clientVersion ?? process.env.OPENCODEX_VERSION ?? "0.0.0"));
    try { await finished; } finally {
      if (rotationFrom && history) store.releaseUnusedRebuild(key, rotationFrom, lease);
    }
  }
}
