import { createHash, randomBytes, randomUUID } from "node:crypto";
import { closedSessionReplyCard, createGroupSessionActions, createRoleSessionActions, groupNewSessionCommand, hasRoleSessionWork, hasSessionWork, isNewSessionAction, isNewSessionCommand, matchesSessionBinding, newSessionCommandCard, respondWithLatePatch, roleSessionCommandCard, sessionConfigVersion, switchSessionCard, type RoleSessionScope } from "./commands/new-session.ts";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { createRegistrationAdapter, createSetupService } from "./bots/manager-menu.ts";
import type { ManagementSettingsPort } from "./bots/management-handler.ts";
import { createBotSettingsController, findProviderInCatalog, isSettingsCommand, type BotSettingsSession, type ResolvedSettingsSubmission } from "./commands/settings.ts";
import { roleBindingGeneration, roleInFlightTasks, stopRoleTasks } from "./bots/role-stop.ts";
import type { ManagementService } from "./bots/management.ts";
import { ACTIVE_APPROVAL_STATES, operationsForLegacy } from "./store/bot-catalog.ts";
import { readBotDirsConfig } from "../shared/provision.ts";
import { assembleStorage } from "./store/paths.ts";
import type { RegisterApp } from "./channel/feishu/register-app.ts";
import { isRoleAcknowledgement, roleText } from "./core/route.ts";
import type { BotCatalog } from "../shared/bots.ts";
import { readJsonStrict } from "./store/files.ts";
import { StateStore } from "./store/state-store.ts";
import { recordDispatchFailure, type DispatchStage } from "./paseo/dispatch-errors.ts";
import { clearPendingStop, loadPendingStops, savePendingStop, type PendingStop } from "./store/pending-stops.ts";
import { readAppSecret, writeAppSecret, deleteAppSecret, secretHint, type Credentials } from "./store/secret-store.ts";
import { clearPendingStatusRevocation, hasPendingStatusRevocation, markPendingStatusRevocation } from "./store/status-revocation.ts";
import { canSendReplyFile, createFeishuDeps, FeishuChannel, sendReplyWithLongFileSupport, validateAppId, type ConnectionState, type FeishuDeps } from "./channel/feishu/feishu-channel.ts";
import { loadLark } from "./channel/feishu/runtime-loader.ts";
import { wait, within, systemClock, type TimerClock } from "./paseo/deadline.ts";
import { connectLocalDaemon, type BotSettingsDaemonPort } from "./paseo/daemon.ts";
import { createDaemonNewSessionPort, summarizeSession, type NewSessionPort, type SessionConfig } from "./paseo/new-session.ts";
import { createAgentPort, isConnectionError, type AgentPort } from "./paseo/agents.ts";
import { isBlank } from "./core/text.ts";
import { clearInterrupt, settleInterrupt, withoutReply } from "./core/jobs.ts";
import { formatQuestionFallback, questionGrace, type QuestionFallbackTexts, type QuestionGrace } from "./core/question-fallback.ts";
import { agentQueue, cancelQueuedJobs, chatQueueFull, judgePriorityAction, promoteQueuedJob } from "./core/queue.ts";
import * as core from "./core/index.ts";
import type { AgentProgress, CardAction, CardActionResponse, HostUploadResult, MembershipEvent, NormalizedMessage, PermissionRequest, ReplyThreadTarget, SendResult } from "./core/types.ts";
import { MAX_INTERRUPT_ATTEMPTS, PluginStateSchema, type Approval, type Binding, type Job, type OwnerUnionRecord, type PluginState } from "../shared/state.ts";
import {
  deliverStopNotice, executeStop, hasStopRequest, isStopCommand, isStopEventExpired, rememberStopRequest, stopReceipt, turnHasStopped,
  type StopAgent, type StopResult,
} from "./commands/stop.ts";
import { type ErrorCode, UserFacingError } from "./core/errors.ts";
import { messages } from "./i18n.ts";
import { logDiagnostic } from "./diag/log.ts";
import { generatePairCode, hashPairCode } from "./pairing/code.ts";
import { authorizeBindingStatus, reconcileBindingStatus } from "./pairing/status-authorization.ts";
import { createNotices } from "./pairing/notices.ts";
import type { Outcome } from "./core/pairing.ts";
import { WriteChain } from "./store/chain.ts";
import { watchPreferences, type PreferenceSource } from "./settings/preferences.ts";
import { chatNames } from "./channel/feishu/chat-names.ts";
import { probe } from "./channel/feishu/probe.ts"; import { createReplyFollowUpTracker, isReplyCodeFoldingEnabled, isReplyFollowUpBindingCurrent, pushWelcomeFollowUps, replyFollowUpTexts, shouldFallbackCodeFold, tripReplyCodeFoldFallback } from "./channel/feishu/follow-up.ts"; import { createThreadDestinationMap, createThreadedNoticeChannel, createThreadedStatusChannel } from "./channel/feishu/thread-reply.ts";
import { createApprovalLane, verifyApprovalPath, type PendingCheckResult } from "./cards/approval-lane.ts"; import { isRichQuestionApproval, usesQuestionCardRequest } from "./core/question-flow.ts"; import { dispatchQuestionCardAction, renderQuestionCard, renderQuestionCardOutcome, tryAnswerOpenQuestion } from "./cards/question-card.ts";
import { createPreviewReader } from "./cards/preview-reader.ts";
import { createRateLimiter, type RateLimiter } from "./cards/rate-gate.ts";
import { createStatusLane, createNoteSender } from "./cards/status-lane.ts";
import { createGroupStatus, groupStatusAuthorization, hasGroupStatusReply, isGroupStatusCommand,
  matchesGroupStatusScope, rememberGroupStatusReply, type GroupStatusRequest, type GroupStatusScope } from "./commands/status.ts";
import { createF6Controller } from "./f6/controller.ts";
import { attemptIdentityChallenge, parseIdentityCommand } from "./core/feishu-identity.ts";
import { hashIdentityCode } from "./pairing/identity-code.ts";
import type { F7SessionSnapshot } from "./f7/send.ts";
import { createF7AgentTool } from "./f7/agent-tool.ts";
import { createFollowController } from "./follow/controller.ts";
import { loadFollowDeclaration } from "./follow/declaration.ts";
import { nextBindingGeneration, rememberFollowBinding } from "../shared/g-follow.ts";
import type { GCapabilitiesLoadResult } from "../shared/g-common.ts";
import { createExtensions, createGCardsEventConsumer } from "./extensions/index.ts";
import type { GCardCommandMatch } from "./extensions/cards.ts";
import type { SharedCardBudget } from "./extensions/budget.ts";
import type { GCardDataEvent, GCardEventOutcome } from "../shared/g-cards.ts";
import type { TransferPort, TransferSession, TransferStore } from "./transfer/types.ts";
import { createNoticeManager, type NoticeSessionSnapshot } from "./notices/manager.ts";
import { createNoticeAgentTool } from "./notices/tool.ts";
import type { GEventConsumption, GEventConsumer, GEventDelivery, GSlotBindingResolver } from "../shared/g-events.ts";
import type { RpcInput } from "@getpaseo/plugin";
import { credentialsTest } from "../shared/contracts.ts";
import { en } from "../shared/i18n/en.ts";
import { MediaFileStore, onMediaSaved } from "./store/media-files.ts";
import { createMediaCapabilities, type MediaCapabilitySource } from "./media/capabilities.ts";
import { createMediaAgentTool } from "./media/agent-tool.ts";
import type { Locale } from "../shared/settings.ts";
import { captureOwnerUnionCandidate, migrateLegacyOwnerUnion, OwnerUnionStore, persistOwnerUnion } from "./store/owner-union.ts";
import { migrateLegacyRootPinConfig, PinConfigStore } from "./store/pin-config.ts";
import type { MediaSessionSnapshot } from "./media/outbound.ts";
import { canReceiveGroupMedia, createPendingGroupMedia, withGroupMediaNote, type GroupMediaBatch } from "./media/group.ts";
import { acquireInbound, bindingStillMatches, mediaExpired, newInboundMedia, uploadGroupInbound, uploadInbound, type InboundRejectionReason } from "./media/inbound.ts";
type Port = AgentPort & {
  modelName?(agentId: string): Promise<string>;
  connected?(): boolean;
  close(): Promise<void>;
  uploadFile?: (input: { fileName: string; mimeType: string; bytes: Uint8Array; requestId?: string }) =>
    Promise<HostUploadResult>;
};
type Clock = TimerClock & { now(): string };
type StopRequest = { agentId: string; ownerOpenId: string; boundAt: string };
type TurnObserver = {
  watch?: Awaited<ReturnType<NonNullable<AgentPort["observeTurn"]>>>;
  retry?: unknown;
};
const MEDIA_MAX_ATTEMPTS = 5;
const MEDIA_CLEANUP_INTERVAL_MS = 60 * 60 * 1000;
const TERMINAL_APPROVAL_STATES = new Set<Approval["state"]>(["answered", "elsewhere", "failed", "dropped"]);

function oldestTerminalApprovalIndex(approvals: Approval[], agentId: string, pendingIds: Set<string>): number {
  let index = -1;
  let earliestTime = Infinity;
  let earliestRaw = "";
  for (let i = 0; i < approvals.length; i++) {
    const row = approvals[i];
    if (!TERMINAL_APPROVAL_STATES.has(row.state) || (row.agentId === agentId && pendingIds.has(row.requestId))) continue;
    const parsed = Date.parse(row.createdAt);
    const time = Number.isFinite(parsed) ? parsed : Infinity;
    if (index < 0 || time < earliestTime || (time === earliestTime && row.createdAt < earliestRaw)) {
      index = i;
      earliestTime = time;
      earliestRaw = row.createdAt;
    }
  }
  return index;
}

export function createRuntime(deps: Dependencies) {
  let store = new StateStore({ root: deps.root }), ownerUnion = deps.ownerUnion ?? new OwnerUnionStore({ root: deps.root });
  let releaseApp: (() => Promise<void>) | undefined;
  let connectionState: ConnectionState | "stopped" = "stopped";
  const storage = deps.prepareStorage;
  const readSecret = async () => storage ? (await storage()).secrets.read() : readAppSecret(deps.root);
  let followDeclaration: GCapabilitiesLoadResult = { status: "disabled" };
  const clock: Clock = deps.clock ?? { ...systemClock, now: () => new Date().toISOString() };
  const questionFallback = createQuestionFallbackRunner(clock, () => store.get().jobs);
  const monotonic = deps.monotonic ?? (() => performance.now());
  const random = deps.random ?? (() => randomBytes(16).toString("hex"));
  let state: RuntimeStatus["state"] = "stopped";
  let code: ErrorCode | null = null;
  let loaded = false;
  let live = false;
  let accepting = false;
  const statusRevocationWrites = new WriteChain();
  const waitingAgents = new Set<string>();
  const earlyStops: { message: NormalizedMessage; request: StopRequest; token: number }[] = [];
  // An in-flight stop fences the reply but keeps the job at the head of its queue.
  const stopLatches = new Map<string, "inFlight" | "terminal">();
  const stopPreparing = new Set<string>();
  const maxStopCleanupAttempts = 4;
  const stopCleanups = new Map<string, { attempts: number; removing: boolean; timer?: unknown }>();
  const isStopped = (job: Job) => job.stoppedAt !== undefined || stopLatches.get(job.id) === "terminal";
  const isTerminal = (job: Job) => withoutReply(job) || isStopped(job);
  const stopPersistTimers = new Map<string, unknown>();
  const stopPersistAttempts = new Map<string, number>();
  const wakeRequested = new Set<string>();
  let stopping: Promise<void> | undefined;
  let startup: Promise<void> | undefined;
  let channel: FeishuChannel | undefined;
  let setupService: Awaited<ReturnType<typeof createSetupService>> | undefined;
  let setupAbort: AbortController | undefined;
  let setupState: "disabled" | "ready" | "needs_reconciliation" = "disabled";
  const setupStorage = new Map<string, ReturnType<typeof assembleStorage>>();
  let channelAppId: string | undefined;
  let port: Port | undefined;
  let generation = 0;
  let session = new AbortController();
  let lastConnectDiagnostic = -Infinity;
  function reportConnectionFailure() {
    const now = Date.parse(clock.now());
    if (now - lastConnectDiagnostic >= 300_000) {
      logDiagnostic("PASEO_UNAVAILABLE");
      lastConnectDiagnostic = now;
    }
  }
  const replyFailures = new Map<string, number>();
  const progressMap = new Map<string, AgentProgress>();
  const progressInflight = new Set<string>();
  const timers = new Map<string, unknown>();
  const workers = new Map<string, Promise<void>>();
  const replyPolls = new Map<string, AbortController>();
  const turnObservers = new Map<string, TurnObserver>();
  const queueStops = new Map<string, string | undefined>(), liveStopCards = new Map<string, string>(), cardStopInFlight = new Set<string>(); let cardStopSeq = 0;
  function clearAgentCode(onlyPaseo = false) {
    if (code === "PASEO_UNAVAILABLE" || (!onlyPaseo && code === "AGENT_UNAVAILABLE")) code = null;
  }
  const retries = new Map<string, number>(), dispatchAttempts = new Map<string, number>(), sendingBackoffAttempts = new Map<string, number>(), replyFollowUps = createReplyFollowUpTracker(), threadDestinations = createThreadDestinationMap();
  function clearJobDispatchAttempts(jobId: string) { dispatchAttempts.delete(jobId); sendingBackoffAttempts.delete(jobId); }
  const mediaAttempts = new Map<string, number>();
  const mediaFirstSend = new Set<string>();
  const mediaFiles = new MediaFileStore({ root: deps.root });
  let mediaCleanupTimer: unknown;
  let mediaCleanupUnsubscribe: (() => void) | undefined;
  let statusLane: ReturnType<typeof createStatusLane> | undefined;
  let previewReader: ReturnType<typeof createPreviewReader> | undefined;
  let approvalLane: ReturnType<typeof createApprovalLane> | undefined;
  let noteSender: ReturnType<typeof createNoteSender> | undefined;
  let extensions: ReturnType<typeof createExtensions> | undefined;
  const f6 = createF6Controller({
    clock,
    runtimeState: () => state,
    runtimeCode: () => code,
    generation: () => generation,
    isLoaded: () => loaded,
    isLive: () => live,
    isStopping: () => !!stopping,
    hasChannel: () => !!channel,
  });
  const groupStatus = createGroupStatus({
    now: monotonic,
    clock,
    active: () => live && accepting,
    connection: () => {
      if (state === "starting") return "connecting";
      if (state !== "running") return "unknown";
      const connected = port?.connected?.();
      return connected === true ? "connected" : connected === false ? "disconnected" : "unknown";
    },
    refresh: async agentId => {
      if (!port) return null;
      const snapshot = await port.snapshot(agentId, session.signal);
      return snapshot === null ? null : { busy: snapshot.busy };
    },
    state: () => loaded ? store.get() : null,
    isStopped: isTerminal,
    texts: () => texts(),
    timeZone: deps.timeZone,
    verify: scope => statusScopeValid(scope),
  });

  function statusScopeValid(scope: GroupStatusScope): boolean {
    if (!live || !accepting || !loaded) return false;
    const binding = store.get().bindings.find(row => row.chatId === scope.chatId) ?? null;
    return matchesGroupStatusScope(scope, {
      appId: channelAppId ?? null,
      generation,
      signal: session.signal,
      binding,
    });
  }

  // Finish revoking before opening intake. A crash before marker removal safely repeats the revocation.
  async function syncStatusApp(appId: string, current: () => boolean) {
    const activeStore = store;
    const pending = await hasPendingStatusRevocation(deps.root);
    if (!current()) return;
    const state = activeStore.get();
    const anchor = state.groupStatusAppAnchor ?? null;
    const legacyClear = state.groupStatusAppCleared ?? false;
    const revoke = pending || legacyClear || (anchor !== null && anchor !== appId);
    const legacy = (state.groupStatusAuthorizationGeneration ?? null) === null;
    const hasHistory = state.bindings.length > 0 || anchor !== null || legacyClear ||
      (state.groupStatusApp ?? null) !== null || (state.groupStatusRevoked ?? []).length > 0;
    if (hasHistory && (revoke || legacy)) {
      await activeStore.update(draft => {
        if (!current()) throw new UserFacingError("STOPPED");
        reconcileBindingStatus(draft, appId, revoke);
      });
    }
    if (pending) {
      await statusRevocationWrites.run(async () => {
        if (current()) await clearPendingStatusRevocation(deps.root);
      });
    }
  }

  function readF7Session(): F7SessionSnapshot {
    if (lifetime.signal.aborted || session.signal.aborted || stopping || state === "stopped") {
      return { kind: "stopped" };
    }
    if (state === "not_configured") return { kind: "not_configured" };
    if (!live || !accepting || state !== "running" || !channel || !channelAppId) {
      return { kind: "unavailable" };
    }
    return { kind: "ready", appId: channelAppId, generation, source: channel, bindings: store.get().bindings };
  }

  function readTransferSession(): TransferSession {
    return readF7Session();
  }

  async function sendTransferCard(
    chatId: string, card: object, uuid: string, signal: AbortSignal, beforePost: () => boolean,
  ): Promise<SendResult> {
    const sender = noteSender;
    if (!live || !sender) throw new UserFacingError("STOPPED");
    const token = generation;
    return sender(chatId, card, uuid, signal, () => live && generation === token, beforePost);
  }

  // G3 sees only the narrow store, session, card and agent ports. Closures follow the
  // current store and connection across a restart.
  const transferStore: TransferStore = {
    get: () => store.get(),
    update: (mutator, beforePublish) => store.update(mutator, beforePublish),
  };
  const transferAgent: TransferPort = {
    snapshot: (agentId, signal) => {
      if (!port) throw new UserFacingError("PASEO_UNAVAILABLE");
      return port.snapshot(agentId, signal);
    },
    transfer: (agentId, text, requestKey, sourceAgentId, beforeSend, signal, onRefusal) => {
      const active = port;
      if (!active?.transfer) throw new UserFacingError("PASEO_UNAVAILABLE");
      return active.transfer(agentId, text, requestKey, sourceAgentId, beforeSend, signal, onRefusal);
    },
  };

  function readNoticeSession(): NoticeSessionSnapshot {
    if (lifetime.signal.aborted || session.signal.aborted || stopping || state === "stopped") {
      return { kind: "stopped" };
    }
    if (state === "not_configured") return { kind: "not_configured" };
    if (!live || !accepting || state !== "running" || !channel || !channelAppId) {
      return { kind: "unavailable" };
    }
    return { kind: "ready", appId: channelAppId, generation, source: channel, bindings: store.get().bindings };
  }

  // G1: outbound media uses the same live session as F7, plus the host snapshot
  // that supplies the caller's cwd.
  function readMediaSession(): MediaSessionSnapshot {
    if (lifetime.signal.aborted || session.signal.aborted || stopping || state === "stopped") {
      return { kind: "stopped" };
    }
    if (state === "not_configured") return { kind: "not_configured" };
    if (!live || !accepting || state !== "running" || !channel || !channelAppId || !port) {
      return { kind: "unavailable" };
    }
    const active = port;
    return {
      kind: "ready",
      appId: channelAppId,
      generation,
      source: channel,
      bindings: store.get().bindings,
      async snapshot(agentId, signal) {
        if (typeof active.agentInfo === "function") return active.agentInfo(agentId, signal);
        const snapshot = await active.snapshot(agentId, signal);
        return snapshot ? { archived: snapshot.archived, cwd: null } : null;
      },
    };
  }

  function mediaStillCurrent(media: NonNullable<Job["media"]>): boolean {
    if (channelAppId !== media.appId) return false;
    return bindingStillMatches(media, store.get().bindings);
  }

  function mediaGrantActive(media: NonNullable<Job["media"]>): boolean {
    try {
      return deps.mediaCapabilities?.approve(media.binding, media.appId, "receive_media") != null;
    } catch {
      return false;
    }
  }

  function mediaBindingGuard(media: NonNullable<Job["media"]>, token: number, signal: AbortSignal) {
    return () => live && generation === token && !signal.aborted &&
      mediaStillCurrent(media) && mediaGrantActive(media);
  }

  function mediaFailureText(reason: InboundRejectionReason | "expired" | "host_failed"): string {
    switch (reason) {
      case "too_large": return texts().mediaTooLarge;
      case "invalid_type":
      case "empty": return texts().mediaInvalidType;
      case "save_failed": return texts().mediaSaveFailed;
      case "expired": return texts().mediaExpired;
      default: return texts().mediaRejected;
    }
  }

  function scheduleMediaCleanup(token: number) {
    if (mediaCleanupTimer !== undefined) clock.clearTimeout(mediaCleanupTimer);
    mediaCleanupTimer = clock.setTimeout(() => {
      mediaCleanupTimer = undefined;
      if (!live || generation !== token) return;
      scheduleMediaCleanup(token);
      void mediaFiles.cleanup(clock.now()).catch(() => {
        if (live && generation === token) logDiagnostic("INTERNAL", { operation: "media.cleanup" });
      });
    }, MEDIA_CLEANUP_INTERVAL_MS);
  }

  function hasActiveApprovals(agentId: string): boolean {
    return store.get().approvals.some(a => a.agentId === agentId && ACTIVE_APPROVAL_STATES.has(a.state));
  }

  function followScoped(chatId: string, data = store.get()): boolean {
    return followDeclared(chatId) || data.roleFollow?.bindingGenerations?.[chatId] !== undefined ||
      (data.roleFollow?.authorizations ?? []).some(entry => entry.chatId === chatId);
  }

  // Keep F1 job movement semantics for groups outside a followed slot.
  function jobBindingCurrent(job: Job): boolean {
    if (!followScoped(job.chatId)) return true;
    if (job.boundAt == null || job.appId === undefined || job.ownerOpenId === undefined) return false;
    const binding = store.get().bindings.find(entry => entry.chatId === job.chatId);
    return job.appId === channelAppId && binding !== undefined && binding.agentId === job.agentId &&
      binding.ownerOpenId === job.ownerOpenId && binding.boundAt === job.boundAt;
  }

  function approvalBindingCurrent(approval: Approval): boolean {
    if (approval.boundAt == null || approval.ownerOpenId == null || channelAppId === undefined) return false;
    if (approval.appId !== undefined && approval.appId !== channelAppId) return false;
    const binding = store.get().bindings.find(entry => entry.chatId === approval.chatId);
    return binding !== undefined && binding.agentId === approval.agentId && binding.boundAt === approval.boundAt &&
      binding.ownerOpenId === approval.ownerOpenId;
  }

  function followDeclared(chatId: string): boolean {
    const current = followDeclaration.status === "loaded" ? followDeclaration.declaration : null;
    return current?.bindings.some(entry => entry.chatId === chatId && entry.followSlotId !== undefined) === true;
  }

  async function sendGuardedCard(chatId: string, card: object, uuid: string,
    allowed: () => boolean, replyTo?: ReplyThreadTarget): Promise<SendResult | "cancelled"> {
    const source = channel;
    if (!source) return "cancelled";
    if (!followScoped(chatId)) {
      if (!allowed()) return "cancelled";
      return await source.sendCard(chatId, card, uuid, replyTo ? { replyTo } : undefined);
    }
    const wire = await source.sendGuardedCard(chatId, card, uuid, allowed, replyTo);
    return wire.kind === "cancelled_before_post" ? "cancelled" : wire.result;
  }

  async function terminalizeLegacyJob(jobId: string, receipt?: "accepted" | "uncertain"): Promise<void> {
    clearJobDispatchAttempts(jobId); replyFollowUps.forget(jobId); threadDestinations.forget(jobId); approvalLane?.clearJob(jobId);
    await store.update(draft => {
      const row = draft.jobs.find(entry => entry.id === jobId);
      if (!row || row.reply?.state === "sent") return;
      row.legacyResult = receipt ?? row.legacyResult ?? (row.dispatch === "sent" ? "accepted" : "uncertain");
      row.dispatch = "failed";
      // Keep the frozen cursor, request id and pending reply record for
      // reconciliation; legacy rows are filtered out of the resumable queue.
    });
    unwatchTurn(jobId);
  }

  function resumableJobs(data = store.get()): Job[] {
    return core.resumable(data).filter(job => job.legacyResult === undefined && !isStopped(job));
  }

  function unwatchTurn(jobId: string) {
    const observer = turnObservers.get(jobId);
    turnObservers.delete(jobId);
    if (observer?.retry !== undefined) clock.clearTimeout(observer.retry);
    observer?.watch?.release();
  }

  function settleSuccessor(draft: PluginState, next: Job): string | undefined {
    if (!next.interruptOf) return;
    const previousIndex = draft.jobs.findIndex(row => row.id === next.interruptOf);
    const previous = draft.jobs[previousIndex];
    const nextIndex = draft.jobs.findIndex(row => row.id === next.id);
    const settled = settleInterrupt(previous && !isStopped(previous) ? previous : undefined, next, clock.now());
    draft.jobs[nextIndex] = settled.next;
    if (settled.previous && settled.previous !== previous) {
      draft.jobs[previousIndex] = settled.previous;
      return settled.previous.id;
    }
  }

  function finishSuperseded(jobId: string) {
    retries.delete(jobId); clearJobDispatchAttempts(jobId); approvalLane?.clearJob(jobId);
    replyFailures.delete(jobId);
    progressMap.delete(jobId);
    previewReader?.unwatch(jobId);
    unwatchTurn(jobId);
  }

  async function watchTurn(job: Job, token: number) {
    if (!job.after || job.turnEnded || turnObservers.has(job.id) || !port?.observeTurn) return;
    const signal = session.signal;
    const currentStore = store;
    const observer: TurnObserver = {};
    turnObservers.set(job.id, observer);
    const active = () => live && generation === token && turnObservers.get(job.id) === observer;
    const lost = () => {
      if (!active() || observer.retry !== undefined) return;
      observer.watch?.release();
      observer.watch = undefined;
      logDiagnostic("PASEO_UNAVAILABLE", { operation: "interrupt.observe" });
      observer.retry = clock.setTimeout(() => {
        if (!active()) return;
        turnObservers.delete(job.id);
        const current = currentStore.get().jobs.find(entry => entry.id === job.id);
        if (current && !isTerminal(current) && (current.reply === null || current.reply.state === "pending")) {
          void watchTurn(current, token);
        }
      }, core.backoff(0));
    };
    try {
      const alreadySent = job.dispatch === "sent" || job.sendStartedAt !== undefined;
      const watch = await port.observeTurn(job.agentId, job.after, job.id, alreadySent,
        outcome => {
          if (!active()) return;
          if (outcome === "canceled" && questionFallback.ownsCancellation(job.id)) {
            unwatchTurn(job.id);
            return;
          }
          void currentStore.update(draft => {
            const current = draft.jobs.find(entry => entry.id === job.id);
            // A cancellation also fences a pending formal reply, if already composed.
            if (current && !isTerminal(current) && current.reply?.state !== "sent") current.turnEnded ??= outcome;
          }).then(() => {
            if (!live || generation !== token) return;
            unwatchTurn(job.id);
            if (outcome === "canceled") {
              previewReader?.unwatch(job.id);
              const priorProgress = progressMap.get(job.id); if (priorProgress?.steps?.length) progressMap.set(job.id, { turnFound: true, phase: priorProgress.phase, waiting: false, steps: priorProgress.steps }); else progressMap.delete(job.id);
              kickAgentCards(job.agentId, job.id);
            }
            if (outcome !== "failed") wakeAgent(job.agentId);
          }, () => logDiagnostic("INTERNAL", { operation: "interrupt.turnEnd" }));
        }, signal, lost);
      if (!active() || observer.retry !== undefined) { watch?.release(); return; }
      observer.watch = watch;
    } catch {
      lost();
    }
  }

  const handleGroupSessionAction = createGroupSessionActions();
  async function cardAction(action: CardAction, token: number): Promise<CardActionResponse> {
    try {
      if (!live || generation !== token) {
        return { toast: isStopCardAction(action) ? { type: "info", content: texts().cardStopEnded } : { type: "error", content: texts().approvalStale } };
      }
      const newSession = channel && channelAppId && isNewSessionAction(action.value) ? await handleGroupSessionAction(action, {
        appId: channelAppId, locale: prefs.locale(), active: () => live && generation === token,
        state: () => store.get(),
        daemon: deps.newSessionPort ?? createDaemonNewSessionPort(deps.home, session.signal),
        patch: (messageId, data, current) => channel?.patchGuardedCard(messageId, data, current) ?? Promise.resolve(),
        rebind: async (scope, agentId) => {
          await store.update(draft => {
            const binding = draft.bindings.find(row => row.chatId === scope.chatId);
            if (!live || generation !== token || !binding || !matchesSessionBinding(binding, scope) || hasSessionWork(draft, scope.chatId)) {
              throw new UserFacingError("STOPPED");
            }
            binding.agentId = agentId;
            binding.boundAt = nextBindingGeneration(binding.boundAt, clock.now());
            if (followScoped(binding.chatId, draft)) rememberFollowBinding(draft, binding);
            if (binding.groupStatusAuthorization?.appId === scope.appId) authorizeBindingStatus(draft, scope.appId, binding.chatId);
          }, () => { if (!live || generation !== token) throw new UserFacingError("STOPPED"); });
        },
      }) : null;
      if (newSession) return newSession;
      const extension = extensions ? await extensions.action(action, channelAppId ?? null) : null;
      if (extension !== null) return extension;
      const stopResponse = handleStopCardAction(action, token);
      if (stopResponse !== null) return stopResponse;
      const qCurrent = (ap: Approval) => { const j = store.get().jobs.find(r => r.id === ap.jobId); return approvalBindingCurrent(ap) && !!j && j.reply === null && !isTerminal(j) && !stopLatches.has(j.id) && !stopPreparing.has(j.id); };
      const qResp = await dispatchQuestionCardAction({ state: store.get(), action, lane: approvalLane, texts: texts(), isCurrent: qCurrent });
      if (qResp !== null) return qResp;
      if (!approvalLane) return { toast: { type: "error", content: texts().approvalStale } };
      const verdict = core.judgeAction(store.get(), action);
      switch (verdict.kind) {
        case "ignore": return {};
        case "stale": return { toast: { type: "error", content: texts().approvalStale } };
        case "forbidden": return { toast: { type: "error", content: texts().approvalForbidden } };
        case "settled": return { card: { type: "raw", data: core.renderApprovalCard(verdict.approval, texts(), approvalLane.metaOf(verdict.approval.id)) } };
        case "accept":
          if (!approvalBindingCurrent(verdict.approval)) return { toast: { type: "error", content: texts().approvalStale } };
          return await approvalLane.accept(verdict.approval.id, verdict.choice.id);
      }
    } catch {
      return {};
    }
  }

  function observeProgress(agent: Port, job: Job, token: number, signal: AbortSignal) {
    if (!statusLane || !job.after || progressInflight.has(job.id)) return;
    progressInflight.add(job.id);
    void (async () => {
      try {
        const observed = await agent.progress(job.agentId, job.after!, job.id, signal);
        if (generation !== token || !live) return;
        const current = store.get().jobs.find(j => j.id === job.id);
        if (!current || current.reply !== null || isTerminal(current) || !jobBindingCurrent(current)) return;
        // P022-B4: the read may have taken seconds; re-check its waiting flag against the latest approvals.
        progressMap.set(job.id, core.openWaiting(observed, store.get().approvals, current.agentId)!);
        statusLane?.kick(job.id);
      } catch {
        // Ignore progress errors without affecting reply polling or diagnostics.
      } finally {
        if (generation === token) progressInflight.delete(job.id);
      }
    })();
  }

  // P022-B4: an approval answered after the progress was stored also ends the waiting view.
  function settledProgress(observed: AgentProgress | null, jobId: string): AgentProgress | null {
    if (!observed?.waiting) return observed;
    const snapshot = store.get();
    const job = snapshot.jobs.find(row => row.id === jobId);
    return job ? core.openWaiting(observed, snapshot.approvals, job.agentId) : observed;
  }

  function kickAgentCards(agentId: string, primaryJobId: string) {
    if (!statusLane) return;
    statusLane.kick(primaryJobId);
    for (const row of store.get().jobs) {
      if (row.agentId === agentId && row.id !== primaryJobId && !row.card?.closed) {
        statusLane.kick(row.id);
      }
    }
  }

  // G2bc: clear an old backoff timer and let the same agent pick up newer work now.
  function wakeAgent(agentId: string) {
    const timer = timers.get(agentId);
    if (timer !== undefined) {
      clock.clearTimeout(timer);
      timers.delete(agentId);
    }
    if (!live) { waitingAgents.add(agentId); return; }
    if (workers.has(agentId)) { wakeRequested.add(agentId); return; }
    if (timers.has(agentId)) return;
    schedule(agentId, 0);
  }

  type StopPersistOutcome = "marked" | "alreadyReplied" | "unpersisted" | "gone";

  function matchesStopBinding(fresh: Binding | undefined, binding: Binding): boolean {
    return fresh !== undefined && fresh.agentId === binding.agentId &&
      fresh.ownerOpenId === binding.ownerOpenId && fresh.boundAt === binding.boundAt;
  }

  function forgetStopCleanup(jobId: string) {
    const cleanup = stopCleanups.get(jobId);
    if (cleanup?.timer !== undefined) clock.clearTimeout(cleanup.timer);
    stopCleanups.delete(jobId);
  }

  function scheduleStopCleanup(jobId: string, token: number) {
    const cleanup = stopCleanups.get(jobId);
    if (!live || generation !== token || !cleanup || cleanup.removing || cleanup.timer !== undefined ||
        cleanup.attempts >= maxStopCleanupAttempts || stopPreparing.has(jobId)) return;
    cleanup.timer = clock.setTimeout(() => {
      cleanup.timer = undefined;
      void removeReleasedStop(jobId, token);
    }, core.backoff(cleanup.attempts - 1));
  }

  function removeReleasedStop(jobId: string, token: number) {
    const cleanup = stopCleanups.get(jobId);
    if (!live || generation !== token || !cleanup || cleanup.removing || stopPreparing.has(jobId)) return;
    if (cleanup.timer !== undefined) clock.clearTimeout(cleanup.timer);
    cleanup.timer = undefined;
    cleanup.removing = true;
    cleanup.attempts += 1;
    return clearPendingStop(deps.root, jobId).then(() => {
      if (stopCleanups.get(jobId) === cleanup) forgetStopCleanup(jobId);
    }, () => {
      if (stopCleanups.get(jobId) !== cleanup) return;
      logDiagnostic("INTERNAL", { operation: "stop.journalClear" });
      cleanup.removing = false;
      if (cleanup.attempts >= maxStopCleanupAttempts && !store.get().jobs.some(job => job.id === jobId)) {
        forgetStopCleanup(jobId);
        return;
      }
      scheduleStopCleanup(jobId, token);
    });
  }

  function releaseStopIntent(jobId: string, token: number) {
    if (!live || generation !== token) return;
    stopLatches.delete(jobId);
    const cleanup = stopCleanups.get(jobId);
    if (cleanup) cleanup.attempts = 0;
    else stopCleanups.set(jobId, { attempts: 0, removing: false });
    return removeReleasedStop(jobId, token);
  }

  async function persistStopped(job: Job, binding: Binding, priorityJobId?: string): Promise<StopPersistOutcome> {
    let outcome: StopPersistOutcome = "gone";
    let replacedId: string | undefined;
    try {
      await store.update(draft => {
        const target = draft.jobs.find(row => row.id === job.id);
        const fresh = draft.bindings.find(row => row.chatId === binding.chatId);
        if (!target || target.supersededBy || target.chatId !== binding.chatId || target.agentId !== binding.agentId ||
            !matchesStopBinding(fresh, binding) || !jobBindingCurrent(target) || !core.jobMatchesBinding(target, binding)) {
          outcome = "gone";
          return;
        }
        // First settlement wins: a delivered reply is never rewritten as stopped.
        if (target.reply?.state === "sent") {
          outcome = "alreadyReplied";
          return;
        }
        if (target.stoppedAt === undefined) target.stoppedAt = clock.now();
        // Stop attribution independently confirms the successor reached the host.
        replacedId = settleSuccessor(draft, target);
        if (priorityJobId) draft.jobs = promoteQueuedJob(draft.jobs, target.agentId, priorityJobId);
        outcome = "marked";
      });
    } catch {
      outcome = "unpersisted";
      replacedId = undefined;
    }
    if (replacedId !== undefined) finishSuperseded(replacedId);
    return outcome;
  }

  function finishStopped(job: Job) {
    clearJobDispatchAttempts(job.id); approvalLane?.clearJob(job.id);
    progressMap.delete(job.id);
    previewReader?.unwatch(job.id);
    unwatchTurn(job.id);
    replyPolls.get(job.agentId)?.abort();
    kickAgentCards(job.agentId, job.id);
    wakeAgent(job.agentId);
  }

  function scheduleStopRecovery(entry: PendingStop, token: number, confirmed: boolean) {
    const id = entry.jobId;
    const attempt = stopPersistAttempts.get(id) ?? 0;
    stopPersistAttempts.set(id, attempt + 1);
    const previous = stopPersistTimers.get(id);
    if (previous !== undefined) clock.clearTimeout(previous);
    const timer = clock.setTimeout(() => {
      stopPersistTimers.delete(id);
      void recoverStop(entry, token, confirmed);
    }, core.backoff(attempt));
    stopPersistTimers.set(id, timer);
  }

  async function settleStop(job: Job, entry: PendingStop, token: number, priorityJobId?: string): Promise<StopPersistOutcome> {
    const outcome = await persistStopped(job, entry.binding, priorityJobId);
    if (!live || generation !== token) return outcome;
    if (outcome === "unpersisted") {
      scheduleStopRecovery(entry, token, true);
      return outcome;
    }
    stopPersistAttempts.delete(job.id);
    if (outcome !== "gone" || !store.get().jobs.some(row => row.id === job.id)) {
      await releaseStopIntent(job.id, token);
    }
    if (outcome === "marked" && live && generation === token) finishStopped(job);
    return outcome;
  }

  async function recoverStop(entry: PendingStop, token: number, confirmed = entry.turnId === undefined) {
    if (!live || generation !== token) return;
    const data = store.get();
    const job = data.jobs.find(row => row.id === entry.jobId);
    if (!job || job.stoppedAt !== undefined || job.reply?.state === "sent") {
      stopPersistAttempts.delete(entry.jobId);
      await releaseStopIntent(entry.jobId, token);
      return;
    }
    const binding = entry.binding;
    if (job.chatId !== binding.chatId || job.agentId !== binding.agentId || !jobBindingCurrent(job) ||
        !matchesStopBinding(data.bindings.find(row => row.chatId === binding.chatId), binding)) {
      stopPersistAttempts.delete(entry.jobId);
      logDiagnostic("INTERNAL", { operation: "stop.journalBindingChanged" });
      return;
    }
    if (!confirmed && entry.turnId !== undefined) {
      try {
        const snapshot = await port?.stopSnapshot?.(binding.agentId, session.signal);
        confirmed = !!snapshot && turnHasStopped(snapshot, entry.turnId);
      } catch {
        logDiagnostic("INTERNAL", { operation: "stop.verifyIntent" });
      }
      if (!live || generation !== token) return;
    }
    if (confirmed) await settleStop(job, entry, token);
    else scheduleStopRecovery(entry, token, false);
  }

  function status(): RuntimeStatus {
    const data = loaded ? store.get() : null;
    const currentCode = state === "running" && port?.connected
      ? (port.connected() ? (code === "PASEO_UNAVAILABLE" ? null : code) : "PASEO_UNAVAILABLE") : code;
    return { state, code: currentCode, bindings: data?.bindings.length ?? 0,
      pendingJobs: data ? resumableJobs(data).length : 0 };
  }
  function schedule(agent: string, ms = 0) {
    if (!live) { waitingAgents.add(agent); return; }
    if (workers.has(agent) || timers.has(agent) || queueStops.has(agent)) return;
    timers.set(agent, clock.setTimeout(() => {
      timers.delete(agent);
      const token = generation;
      const work = Promise.resolve().then(() => run(agent, token));
      workers.set(agent, work);
    }, ms));
  }

  function interruptBindingCurrent(job: Job, data = store.get()): boolean {
    const binding = data.bindings.find(row => row.chatId === job.chatId);
    return binding !== undefined && job.appId === channelAppId && job.agentId === binding.agentId &&
      job.ownerOpenId === binding.ownerOpenId && job.boundAt === binding.boundAt;
  }

  async function deferInterrupt(job: Job) {
    // The successor has not reached the host. Let FIFO take over with a fresh cursor.
    clearJobDispatchAttempts(job.id);
    await store.update(draft => {
      const index = draft.jobs.findIndex(entry => entry.id === job.id);
      const row = draft.jobs[index];
      if (!row || row.interruptOf !== job.interruptOf) return;
      draft.jobs[index] = { ...clearInterrupt(row), sendStartedAt: undefined, dispatch: "pending", after: null };
    });
    mediaFirstSend.delete(job.id);
    unwatchTurn(job.id);
  }

  function needsInterruptReconciliation(job: Job): boolean {
    return job.dispatch === "sending" && job.interruptOf !== undefined && job.sendStartedAt !== undefined;
  }

  function plannedInterrupt(job: Job): boolean {
    return job.interruptOf !== undefined && job.legacyResult === undefined &&
      (needsInterruptReconciliation(job) || !isTerminal(job) && (job.dispatch === "pending" || job.dispatch === "sending"));
  }

  async function run(agent: string, token: number) {
    let delay = 0;
    try {
      while (live && generation === token) {
        const data = store.get();
        // State order is durable ingress order. Wall time may move backwards.
        const jobs = resumableJobs(data).filter(j => j.agentId === agent);
        const [head] = jobs;
        const planned = data.jobs.find(job => job.agentId === agent && plannedInterrupt(job));
        const job = planned ?? head;
        if (!job || !live || generation !== token || (queueStops.has(agent) && queueStops.get(agent) !== job.id)) break;
        if (stopLatches.get(job.id) === "inFlight") {
          delay = core.backoff(0);
          break;
        }
        if (isStopped(job) && !job.interruptOf) {
          delay = core.backoff(0);
          break;
        }
        delay = await step(job, token);
        if (delay > 0) break;
      }
    } catch (error) {
      if (live && token === generation) {
        if (isConnectionError(error)) {
          code = "PASEO_UNAVAILABLE";
          reportConnectionFailure();
        } else logDiagnostic(error instanceof UserFacingError ? error.code : "INTERNAL");
      }
      delay = 2000;
    } finally {
      if (generation === token) {
        workers.delete(agent);
        const nextDelay = wakeRequested.delete(agent) ? 0 : delay;
        const data = store.get();
        if (live && (data.jobs.some(j => j.agentId === agent && plannedInterrupt(j)) ||
            resumableJobs(data).some(j => j.agentId === agent))) schedule(agent, nextDelay);
      }
    }
  }
  async function step(job: Job, token: number): Promise<number> {
    const agent = port!;
    const signal = session.signal;
    const starting = store.get().jobs.find(entry => entry.id === job.id);
    if (!starting || (withoutReply(starting) && !needsInterruptReconciliation(starting))) return 0;
    if (!jobBindingCurrent(job)) {
      await terminalizeLegacyJob(job.id);
      return 0;
    }
    const update = async (next: Job) => {
      if (next.dispatch === "sent" && next.interruptOf) {
        await turnObservers.get(next.interruptOf)?.watch?.settleBufferedEnd();
      }
      if (generation !== token) return;
      let replacedId: string | undefined;
      await store.update(draft => {
        const index = draft.jobs.findIndex(j => j.id === job.id);
        if (index >= 0 && draft.jobs[index].legacyResult === undefined) {
          const current = draft.jobs[index];
          if (current.stoppedAt !== undefined && !needsInterruptReconciliation(current)) return;
          if (next.dispatch === "failed" && (isTerminal(current) || stopLatches.has(current.id) || stopPreparing.has(current.id))) return;
          const settled = draft.jobs[index] = {
            ...next,
            stoppedAt: current.stoppedAt,
            turnEnded: current.turnEnded,
            previewCollapsed: current.previewCollapsed,
            previewCollapseState: current.previewCollapseState,
            previewCollapseFailures: current.previewCollapseFailures,
            previewCollapseAttempts: current.previewCollapseAttempts,
            previewCollapseAt: current.previewCollapseAt,
            card: current.card,
          };
          if (settled.dispatch === "sent") replacedId = settleSuccessor(draft, settled);
          if (settled.dispatch === "failed") draft.jobs[index] = clearInterrupt(settled);
        }
      });
      if (generation === token) {
        if (next.reply !== null) {
          progressMap.delete(job.id); approvalLane?.clearJob(job.id);
          previewReader?.unwatch(job.id);
          if (next.dispatch !== "sent" || next.reply.state !== "pending") unwatchTurn(job.id);
        }
        if (replacedId !== undefined) finishSuperseded(replacedId);
        kickAgentCards(job.agentId, job.id);
      }
    };
    const retry = (poll: boolean) => {
      const count = retries.get(job.id) ?? 0;
      retries.set(job.id, count + 1);
      return poll ? Math.min(5000, 2000 * 2 ** count) : core.backoff(count);
    };
    const failDispatch = async (text: string) => {
      retries.delete(job.id); clearJobDispatchAttempts(job.id); mediaAttempts.delete(job.id); mediaFirstSend.delete(job.id);
      const current = store.get().jobs.find(row => row.id === job.id);
      if (!current || isTerminal(current) || current.legacyResult !== undefined ||
          stopPreparing.has(job.id) || stopLatches.has(job.id)) return 0;
      await update(core.queueReply(core.markDispatchFailed(current), text, clock.now(), "error"));
      return 0;
    };
    const callAgentDispatch = async <T>(stage: DispatchStage, fn: () => Promise<T>): Promise<{ ok: true; value: T } | { ok: false; delay: number }> => {
      try { return { ok: true, value: await fn() }; }
      catch (error) {
        if (!live || generation !== token || signal.aborted) return { ok: false, delay: 0 };
        if (isConnectionError(error) || error instanceof UserFacingError) throw error;
        const latest = store.get().jobs.find(row => row.id === job.id);
        if (!latest || isTerminal(latest) || latest.legacyResult !== undefined) { clearJobDispatchAttempts(job.id); return { ok: false, delay: 0 }; }
        if (stopPreparing.has(job.id) || stopLatches.get(job.id) === "inFlight") return { ok: false, delay: core.backoff(0) };
        if (!jobBindingCurrent(latest)) { clearJobDispatchAttempts(job.id); await terminalizeLegacyJob(job.id); return { ok: false, delay: 0 }; }
        code = "AGENT_UNAVAILABLE";
        const outcome = recordDispatchFailure(dispatchAttempts, sendingBackoffAttempts, latest, stage, error);
        return { ok: false, delay: outcome.kind === "exhausted" ? await failDispatch(texts().dispatchAgentUnavailable) : outcome.delay };
      }
    };
    const retryMedia = async (exhaustedText: string, retryAfterMs?: number | null): Promise<number> => {
      const count = (mediaAttempts.get(job.id) ?? 0) + 1;
      mediaAttempts.set(job.id, count);
      if (count > MEDIA_MAX_ATTEMPTS) return failDispatch(exhaustedText);
      return Math.max(core.backoff(count - 1), Math.min(60_000, Math.max(0, retryAfterMs ?? 0)));
    };
    if (job.reply) {
      const now = clock.now();
      if (!core.dueReplies(store.get(), now).some(j => j.id === job.id)) return Date.parse(job.reply.nextAt) - Date.parse(now);
      if (!jobBindingCurrent(job)) {
        await terminalizeLegacyJob(job.id);
        return 0;
      }
      const i = job.reply.cardsSent;
      const latched = () => {
        const current = store.get().jobs.find(j => j.id === job.id);
        return !current || isTerminal(current) || stopLatches.has(current.id);
      };
      if (latched()) return 0;
      const beforePost = () => live && generation === token && !signal.aborted && !latched() && jobBindingCurrent(job);
      const canSendFile = () => canSendReplyFile(deps.mediaCapabilities, store.get().bindings.find(row => row.chatId === job.chatId && row.agentId === job.agentId), channelAppId);
      const persist = async (next: Job) => {
        if (generation !== token || !live || !jobBindingCurrent(job)) return;
        const cur = store.get().jobs.find(j => j.id === job.id);
        if (cur && !isTerminal(cur)) await update(next);
      };
      const binding = store.get().bindings.find(row =>
        row.chatId === job.chatId && row.agentId === job.agentId && row.ownerOpenId === job.ownerOpenId && row.boundAt === job.boundAt);
      const closed = binding && channelAppId ? closedSessionReplyCard(job.reply, prefs.locale(), { ...binding, appId: channelAppId }) : undefined;
      const { totalCards, result, settled: preSettled } = closed ? {
        totalCards: 1,
        result: await channel!.sendCard(job.chatId, closed, core.cardUuid(job.id, 0), {
          guard: "reply", replyTo: threadDestinations.get(job.id),
          beforePost: () => beforePost() && matchesSessionBinding(store.get().bindings.find(row => row.chatId === job.chatId), binding!),
        }),
        settled: undefined,
      } : await sendReplyWithLongFileSupport({
        channel: channel!, job, texts: texts(), now: () => clock.now(), timeZone: deps.timeZone, signal, beforePost, replyTo: () => threadDestinations.get(job.id), canSendFile, persist,
      });
      if (generation !== token || !live) return 0;
      if (!jobBindingCurrent(job)) {
        await terminalizeLegacyJob(job.id);
        return 0;
      }
      if (result.kind === "rejected") {
        if (result.code === "STOPPED") return 0;
        if (result.code === "STOP_GUARD_MISSING") {
          if (latched()) return 0;
          if (followScoped(job.chatId)) {
            await terminalizeLegacyJob(job.id);
            return 0;
          }
        }
      }
      const current = store.get().jobs.find(j => j.id === job.id);
      if (!current || isTerminal(current)) return 0;
      const settled = preSettled ?? core.applyCardResult(job, i, totalCards, result, clock.now());
      if (!preSettled) await update(settled);
      if (settled.reply?.state === "sent" && stopCleanups.has(job.id)) void releaseStopIntent(job.id, token);
      replyFollowUps.onReplySettled({ previousState: job.reply.state, settled, latest: store.get().jobs.find(j => j.id === job.id), result, channel, appId: channelAppId, contents: () => replyFollowUpTexts(texts()), signal, canPush: latest => generation === token && live && !isTerminal(latest) && !stopLatches.has(job.id) && isReplyFollowUpBindingCurrent(latest, channelAppId, store.get().bindings), stillCurrent: latest => generation === token && live && !signal.aborted && isReplyFollowUpBindingCurrent(latest, channelAppId, store.get().bindings) }); return 0;
    }
    if (job.dispatch === "pending" || job.dispatch === "sending") {
      const media = job.media;
      const recoveringMedia = media != null && !job.interruptOf && !mediaFirstSend.has(job.id);
      // A host receipt settles the send independently of the local attachment's lifetime.
      if (needsInterruptReconciliation(job)) {
        const subResult = await callAgentDispatch("submitted", () => agent.submitted(job.agentId, job.after!, job.id, signal));
        if (!subResult.ok) return subResult.delay;
        const submitted = subResult.value;
        if (!live || generation !== token || signal.aborted) return 0;
        if (!jobBindingCurrent(job)) { await terminalizeLegacyJob(job.id, submitted === "found" ? "accepted" : "uncertain"); return 0; }
        if (submitted === "found") {
          retries.delete(job.id); clearJobDispatchAttempts(job.id); clearAgentCode();
          await update(core.markSent(job)); return 0;
        }
        if (submitted === "unknown") return retry(false);
        if (isTerminal(job)) { await update(clearInterrupt(job)); return 0; }
        if ((job.interruptAttempts ?? 0) >= MAX_INTERRUPT_ATTEMPTS) {
          logDiagnostic("PASEO_UNAVAILABLE", { operation: "interrupt.retryExhausted" });
          return failDispatch(texts().interruptSubmitFailed);
        }
      }
      if (media) {
        if (!mediaStillCurrent(media) || !mediaGrantActive(media)) return failDispatch(texts().mediaRejected);
        if (mediaExpired(media, clock.now())) return failDispatch(texts().mediaExpired);
        if (media.stage === "queued") {
          if (!port?.uploadFile || !channel) return failDispatch(texts().mediaRejected);
          const acquired = await acquireInbound(media, job.id, channel, mediaFiles, clock, signal, mediaBindingGuard(media, token, signal));
          if (generation !== token || !live) return 0;
          if (acquired.kind === "cancelled") return 0;
          if (acquired.kind === "rejected") return failDispatch(mediaFailureText(acquired.reason));
          if (acquired.kind === "retry") { logDiagnostic("FEISHU_UNAVAILABLE", { operation: "media.download" });
            return retryMedia(texts().errFEISHU_UNAVAILABLE, acquired.retryAfterMs); }
          await update({ ...job, media: { ...media, stage: "saved", path: acquired.path, savedAt: acquired.savedAt,
            mimeType: acquired.mimeType, fileName: acquired.fileName } });
          return 0;
        }
        if (media.stage === "saved") {
          if (!port?.uploadFile) return failDispatch(texts().mediaRejected);
          const uploaded = await uploadInbound(media, job.id, { uploadFile: port.uploadFile }, mediaFiles, clock, signal,
            mediaBindingGuard(media, token, signal));
          if (generation !== token || !live) return 0;
          if (uploaded.kind === "cancelled") return 0;
          if (uploaded.kind === "expired") return failDispatch(texts().mediaExpired);
          if (uploaded.kind === "rejected") return failDispatch(texts().mediaRejected);
          if (uploaded.kind === "retry") {
            logDiagnostic("PASEO_UNAVAILABLE", { operation: "media.upload" });
            return retryMedia(texts().errPASEO_UNAVAILABLE);
          }
          await update({ ...job, media: { ...media, stage: "uploaded", upload: uploaded.file } });
          return 0;
        }
      }
      const snapResult = await callAgentDispatch("snapshot", () => agent.snapshot(job.agentId, signal));
      if (!snapResult.ok) return snapResult.delay;
      const snapshot = snapResult.value;
      if (generation !== token || !live) return 0;
      if (!jobBindingCurrent(job)) { await terminalizeLegacyJob(job.id); return 0; }
      clearAgentCode(true);
      if (!snapshot || snapshot.archived) {
        retries.delete(job.id); clearJobDispatchAttempts(job.id); clearAgentCode();
        await update(core.queueReply(core.markDispatchFailed(job), texts().gone, clock.now(), "error"));
        return 0;
      }
      if (job.interruptOf && !snapshot.busy) {
        const previous = store.get().jobs.find(row => row.id === job.interruptOf);
        if (previous && previous.turnEnded === undefined && !isTerminal(previous)) { await deferInterrupt(job); return 0; }
      }
      if (job.dispatch === "pending") {
        if (!jobBindingCurrent(job)) { await terminalizeLegacyJob(job.id); return 0; }
        const tailResult = await callAgentDispatch("tail", () => agent.tail(job.agentId, signal));
        if (!tailResult.ok) return tailResult.delay;
        if (generation !== token || !live) return 0;
        if (!jobBindingCurrent(job)) { await terminalizeLegacyJob(job.id); return 0; }
        dispatchAttempts.delete(job.id); clearAgentCode();
        await update(core.markSending(job, tailResult.value));
        if (job.media && generation === token && live && !signal.aborted) mediaFirstSend.add(job.id);
        return 0;
      }
      if (media && (!mediaStillCurrent(media) || !mediaGrantActive(media) || mediaExpired(media, clock.now()))) {
        return failDispatch(mediaExpired(media, clock.now()) ? texts().mediaExpired : texts().mediaRejected);
      }
      await watchTurn(job, token);
      if (!live || generation !== token || signal.aborted) return 0;
      const sending = store.get().jobs.find(row => row.id === job.id);
      if (!sending || isTerminal(sending)) { clearJobDispatchAttempts(job.id); return 0; }
      if (job.interruptOf) {
        const previous = store.get().jobs.find(row => row.id === job.interruptOf);
        if (previous && !interruptBindingCurrent(previous)) { await deferInterrupt(job); return 0; }
      }
      let result: Awaited<ReturnType<AgentPort["send"]>>;
      if (recoveringMedia) {
        // A durable sending job without a first-send permit must reconcile.
        result = "uncertain";
      } else {
        const predecessor = () => job.interruptOf ? store.get().jobs.find(row => row.id === job.interruptOf) : undefined;
        const stopInProgress = (job: Job | undefined) => job !== undefined && (stopPreparing.has(job.id) || stopLatches.get(job.id) === "inFlight");
        if (stopInProgress(predecessor())) return core.backoff(0);
        // Persist the send intent immediately before the host call so a follow
        // can distinguish an in-flight row from one that never started.
        const prepared = await store.update(draft => {
          const row = draft.jobs.find(entry => entry.id === job.id);
          if (!row) return;
          if (row.interruptOf && row.interruptRequested === undefined) {
            const previous = draft.jobs.find(entry => entry.id === row.interruptOf);
            // The host binds the request key to the behavior as well as the prompt.
            row.interruptRequested = previous !== undefined && !isTerminal(previous) &&
              previous.reply === null && previous.turnEnded === undefined && interruptBindingCurrent(previous, draft);
          }
          if (row.interruptOf) row.interruptAttempts = (row.interruptAttempts ?? 0) + 1;
          row.sendStartedAt = clock.now();
        });
        if (generation !== token || !live || signal.aborted) return 0;
        if (!jobBindingCurrent(job)) { await terminalizeLegacyJob(job.id); return 0; }
        if (media && (!mediaBindingGuard(media, token, signal)() || mediaExpired(media, clock.now()))) {
          return failDispatch(mediaExpired(media, clock.now()) ? texts().mediaExpired : texts().mediaRejected);
        }
        const attachments = media?.stage === "uploaded" && media.upload ? [media.upload] : undefined;
        const previous = predecessor();
        if (stopInProgress(previous)) return core.backoff(0);
        const interrupt = prepared.jobs.find(row => row.id === job.id)?.interruptRequested === true;
        if (interrupt && previous && (!interruptBindingCurrent(previous) || (snapshot.busy && (isTerminal(previous) || previous.turnEnded !== undefined)))) {
          return core.backoff(0);
        }
        // Legacy media uses a one-shot permit. Interrupted submits reconcile by request ID.
        if (media) mediaFirstSend.delete(job.id);
        const sendResult = await callAgentDispatch("send", () => agent.send(job.agentId, en.inbound + "\n" + job.text, job.id, signal, attachments, interrupt ? "interrupt" : undefined));
        if (!sendResult.ok) return sendResult.delay;
        result = sendResult.value;
        if (generation !== token) return 0;
        if (!jobBindingCurrent(job)) { await terminalizeLegacyJob(job.id, result === "uncertain" ? "uncertain" : "accepted"); return 0; }
      }
      if (job.interruptOf && result !== "accepted") { sendingBackoffAttempts.delete(job.id); clearAgentCode(); return retry(false); }
      if (result === "uncertain") {
        if (!media) { sendingBackoffAttempts.delete(job.id); clearAgentCode(); return retry(false); }
        if (!mediaBindingGuard(media, token, signal)()) return failDispatch(texts().mediaRejected);
        let reconciled: Awaited<ReturnType<AgentPort["submitted"]>>;
        try { reconciled = await agent.submitted(job.agentId, job.after!, job.id, signal); }
        catch {
          if (generation !== token || !live) return 0;
          if (!jobBindingCurrent(job)) { await terminalizeLegacyJob(job.id, "uncertain"); return 0; }
          logDiagnostic("PASEO_UNAVAILABLE", { operation: "media.reconcile" });
          return failDispatch(texts().mediaInboundUncertain);
        }
        if (generation !== token || !live || signal.aborted) return 0;
        if (!jobBindingCurrent(job)) { await terminalizeLegacyJob(job.id, reconciled === "found" ? "accepted" : "uncertain"); return 0; }
        if (!mediaBindingGuard(media, token, signal)()) return failDispatch(texts().mediaRejected);
        if (reconciled !== "found") {
          if (recoveringMedia && mediaExpired(media, clock.now())) return failDispatch(texts().mediaExpired);
          // An empty or unreadable timeline cannot rule out a host submit.
          return failDispatch(texts().mediaInboundUncertain);
        }
      }
      retries.delete(job.id); clearJobDispatchAttempts(job.id); clearAgentCode();
      await update(core.markSent(job));
      if (live && generation === token && !signal.aborted) questionFallback.track(job.id);
      return 0;
    }
    if (!job.after) throw new UserFacingError("STORE_CORRUPT");
    if (agent.connected?.() === false) return retry(false);
    await watchTurn(job, token);
    if (!live || generation !== token) return 0;
    const observed = store.get().jobs.find(row => row.id === job.id);
    if (!observed || isTerminal(observed)) return 0;
    if (await questionFallback.probe(agent, job, job.id, signal, texts,
      !!threadDestinations.get(job.id), update, () => {
        const current = store.get().jobs.find(row => row.id === job.id);
        return live && generation === token && !!current && !isTerminal(current) && current.reply === null &&
          jobBindingCurrent(current) && !queueStops.has(job.agentId) && !stopPreparing.has(job.id) &&
          !stopLatches.has(job.id) && !cardStopInFlight.has(job.id);
      })) return 0;
    if (!live || generation !== token || signal.aborted) return 0;
    if (queueStops.has(job.agentId) && questionFallback.hasClaim(job.id)) return 1000;
    const poll = new AbortController();
    replyPolls.set(job.agentId, poll);
    const pollSignal = AbortSignal.any([signal, poll.signal]);
    let reply: Awaited<ReturnType<AgentPort["finalReply"]>>;
    try {
      reply = observed.turnEnded === "completed" && agent.completedReply
        ? await agent.completedReply(job.agentId, job.after, job.id, pollSignal)
        : await agent.finalReply(job.agentId, job.after, job.id, 1000, pollSignal);
    } catch (error) {
      if (poll.signal.aborted) return 0;
      if (!live || generation !== token) return 0;
      if (agent.connected?.() === false || isConnectionError(error)) {
        code = "PASEO_UNAVAILABLE";
        return retry(false);
      }
      let unavailable = false;
      try {
        const snapshot = await agent.snapshot(job.agentId, signal);
        unavailable = !snapshot || snapshot.archived;
      } catch (error) {
        if (!live || generation !== token) return 0;
        if (agent.connected?.() === false || isConnectionError(error)) return retry(false);
      }
      if (!live || generation !== token) return 0;
      const failures = (replyFailures.get(job.id) ?? 0) + 1;
      if (!unavailable && failures < 10) {
        replyFailures.set(job.id, failures);
        return core.backoff(failures - 1);
      }
      await update(core.queueReply(job, unavailable ? texts().unavailable : texts().replyFailed, clock.now(), "error"));
      replyFailures.delete(job.id);
      retries.delete(job.id); clearJobDispatchAttempts(job.id);
      return 0;
    } finally {
      replyPolls.delete(job.agentId);
    }
    if (generation !== token || poll.signal.aborted) return 0;
    if (!jobBindingCurrent(job)) {
      await terminalizeLegacyJob(job.id);
      return 0;
    }
    code = null;
    replyFailures.delete(job.id);
    const current = store.get().jobs.find(j => j.id === job.id);
    if (!current || isTerminal(current)) return 0;
    const lane = approvalLane;
    if (reply.kind === "pending") {
      if (lane && hasActiveApprovals(job.agentId)) {
        if (!jobBindingCurrent(job)) {
          await terminalizeLegacyJob(job.id);
          return 0;
        }
        try {
          const pending = await agent.permissions(job.agentId, signal);
          if (!jobBindingCurrent(job)) {
            await terminalizeLegacyJob(job.id);
            return 0;
          }
          if (live && generation === token) {
            await lane.reconcile(job.agentId, pending.map(r => r.requestId));
          }
        } catch {
          // Ignore polling reconciliation errors; next poll will retry.
        }
        if (!live || generation !== token) return 0;
      }
      if (job.reply === null) previewReader?.watch({ id: job.id, agentId: job.agentId, after: job.after });
      observeProgress(agent, job, token, signal);
      return questionFallback.delay(job.id, retry(true));
    }
    if (reply.kind === "attention" && reply.reason === "permission" && lane) {
      let requests: PermissionRequest[];
      try {
        requests = await agent.permissions(job.agentId, signal);
      } catch {
        if (!live || generation !== token) return 0;
        return retry(false);
      }
      const agentInfo = await agent.agentInfo?.(job.agentId, signal).catch(() => null) ?? null;
      const botCwd = agentInfo?.cwd ?? null, isLocal = agentInfo?.isLocal;
      const { remaining } = await lane.filterAutoAllow(job, requests, botCwd, { isLocal });
      if (!live || generation !== token) return 0;
      if (!jobBindingCurrent(job)) { await terminalizeLegacyJob(job.id); return 0; }
      const pathChecks = new Map(await Promise.all(remaining.map(async r => [r.requestId, await verifyApprovalPath(r, botCwd, { isLocal })] as const)));
      const pendingIds = remaining.map(r => r.requestId), pendingSet = new Set(pendingIds);
      const created: string[] = [], metas: Array<[string, core.ApprovalViewMeta]> = [], qDefs: Array<[string, PermissionRequest["questions"]]> = [];
      let fallback = false, activeJob = false;
      await store.update(draft => {
        if (!live || generation !== token || !jobBindingCurrent(job)) return;
        const current = draft.jobs.find(j => j.id === job.id);
        if (!current || current.reply !== null) return;
        activeJob = true;
        // Preserve fallback and dedupe keys for requests still pending in this poll.
        if (draft.approvals.some(a => a.jobId === current.id && a.state === "dropped" && pendingSet.has(a.requestId))) {
          fallback = true;
          return;
        }
        for (const request of remaining) {
          const existing = draft.approvals.find(a => a.agentId === current.agentId && a.requestId === request.requestId);
          if (existing) { if (!lane.metaOf(existing.id)) metas.push([existing.id, core.approvalViewMeta(request, botCwd, pathChecks.get(request.requestId))]); if (!lane.questionsOf(existing.id) && usesQuestionCardRequest(request)) qDefs.push([existing.id, request.questions]); continue; }
          if (draft.approvals.length >= 200) {
            const evict = oldestTerminalApprovalIndex(draft.approvals, current.agentId, pendingSet);
            if (evict < 0) { fallback = true; break; }
            draft.approvals.splice(evict, 1);
          }
          const pathCheck = pathChecks.get(request.requestId);
          const approval = core.newApproval(current, request, texts(), clock.now(), random, { cwd: botCwd, pathCheck });
          approval.boundAt = current.boundAt ?? null;
          approval.appId = channelAppId;
          approval.ownerOpenId = current.ownerOpenId ??
            draft.bindings.find(entry => entry.chatId === current.chatId && entry.agentId === current.agentId)?.ownerOpenId;
          draft.approvals.push(approval);
          created.push(approval.id);
          metas.push([approval.id, core.approvalViewMeta(request, botCwd, pathCheck)]); if (usesQuestionCardRequest(request)) qDefs.push([approval.id, request.questions]);
        }
      });
      if (!activeJob || !live || generation !== token) return 0;
      for (const [id, meta] of metas) lane.rememberMeta(id, meta); for (const [id, qs] of qDefs) lane.rememberQuestions(id, qs);
      await lane.reconcile(job.agentId, pendingIds);
      if (!live || generation !== token) return 0;
      for (const id of created) lane.kick(id);
      if (fallback) {
        retries.delete(job.id); clearJobDispatchAttempts(job.id);
        await update(core.queueReply(job, texts().attention, clock.now(), "error"));
        return 0;
      }
      observeProgress(agent, job, token, signal);
      return retry(true);
    }
    if (lane && hasActiveApprovals(job.agentId)) {
      await lane.reconcile(job.agentId, []);
      if (!live || generation !== token) return 0;
    }
    retries.delete(job.id); clearJobDispatchAttempts(job.id);
    const stripped = reply.kind === "reply" ? core.stripLeadingDivider(reply.text) : "";
    const [text, outcome] = reply.kind === "reply"
      ? [isBlank(stripped) ? texts().empty : stripped, "reply" as const]
      : reply.reason === "interrupted"
      ? [texts().interrupted, "interrupted" as const]
      : [reply.reason === "unmatched" ? texts().unmatched : texts().attention, "error" as const];
    await update(core.queueReply(job, text, clock.now(), outcome));
    return 0;
  }
  async function receive(m: NormalizedMessage, token: number, source: FeishuChannel, appId: string) {
    if (!accepting || generation !== token) throw new UserFacingError("STOPPED");
    const message = { ...m, text: core.stripMentions(m.text, m.mentions, source.botOpenId()) };
    const stopCommand = isStopCommand(message.text);
    const currentState = store.get();
    const boundOwner = stopCommand && currentState.bindings.some(row =>
      row.chatId === message.chatId && row.ownerOpenId === message.senderOpenId);
    if (stopCommand && boundOwner) {
      if (hasStopRequest(currentState.stopRequests ?? [], appId, m.messageId, clock.now())) return;
    } else if (core.isSeen(currentState.seen, m.messageId)) {
      return;
    }
    const candidate = core.pairCandidate(message.text);
    const candidateHash = candidate === null ? null : hashPairCode(candidate);
    if (!stopCommand && !message.media && candidateHash === null && !isGroupStatusCommand(message.text) && parseIdentityCommand(m.text).kind !== "consume" && await tryAnswerOpenQuestion({ lane: approvalLane, message, text: message.text, botOpenId: source.botOpenId(), isCurrent: ap => { const j = store.get().jobs.find(r => r.id === ap.jobId); return approvalBindingCurrent(ap) && !!j && j.reply === null && !isTerminal(j) && !stopLatches.has(j.id) && !stopPreparing.has(j.id); }, commitSeen: async () => { let ok = false; await store.update(draft => { if (accepting && generation === token && !core.isSeen(draft.seen, m.messageId)) { draft.seen = core.remember(draft.seen, m.messageId); ok = true; } }); return ok; }, onTooLong: () => { const replyTo = message.chatType === "group" ? { chatId: message.chatId, replyToMessageId: message.messageId, replyInThread: true as const, ...(message.threadId ? { threadId: message.threadId } : {}), ...(message.rootId ? { rootId: message.rootId } : {}) } : undefined; void source.sendCard(message.chatId, core.renderReply(texts().questionAnswerTooLong)[0], core.cardUuid("q-long:" + message.messageId, 0), replyTo ? { replyTo } : undefined).catch(() => {}); } })) return; const wantsHint = core.wantsUnboundHint(message, source.botOpenId());
    let agent: string | undefined;
    let outcome: Outcome | undefined;
    let hint = false;
    let command: GCardCommandMatch | undefined;
    let statusRequest: GroupStatusRequest | null = null;
    let statusLimited = false;
    let queuedMedia = false, mediaDenied = false, queueFull = false;
    let stopRequest: StopRequest | null = null;
    let newSessionRequest: { scope: Binding; data: object } | undefined;
    let evictedStop: string | undefined; let createdPrivateJobId: string | undefined; let createdGroupJobId: string | undefined; let evictedJobId: string | undefined;
    let pendingUnion: OwnerUnionRecord | undefined;
    const captureOwner = (draft: PluginState) => { pendingUnion = deps.withIdentityLock ? captureOwnerUnionCandidate(ownerUnion, appId, m, draft.verifiedFeishuIdentity) : undefined; };
    const receiveUpdate = async () => { await store.update(draft => { pendingUnion = undefined; mediaDenied = false; createdPrivateJobId = undefined; createdGroupJobId = undefined; evictedJobId = undefined;
      if (deps.withIdentityLock && (!accepting || generation !== token)) throw new UserFacingError("STOPPED");
      const now = clock.now();
      const bypassSeen = stopCommand && draft.bindings.some(row =>
        row.chatId === message.chatId && row.ownerOpenId === message.senderOpenId);
      if (!bypassSeen && core.isSeen(draft.seen, m.messageId)) return;
      if (stopCommand && hasStopRequest(draft.stopRequests ?? [], appId, m.messageId, now)) return;
      draft.seen = core.remember(draft.seen, m.messageId);
      const verified = f6.handleInboundIdentity(draft, appId, m, now);
      captureOwner(draft);
      if (verified) return;
      const result = core.attemptPairing(draft, {
        chatId: message.chatId, senderOpenId: message.senderOpenId, senderType: message.senderType, candidateHash,
      }, now);
      Object.assign(draft, result.state);
      outcome = result.outcome;
      if (outcome.kind === "paired") {
        approvalLane?.clearAllAutoAllow(); const paired = outcome;
        if (paired.previous && followScoped(paired.previous.chatId, draft)) {
          rememberFollowBinding(draft, paired.previous);
        }
        const binding = draft.bindings.find(entry => entry.chatId === paired.chatId);
        if (binding && followScoped(paired.chatId, draft)) {
          const prior = draft.roleFollow?.bindingGenerations?.[paired.chatId] ??
            draft.roleFollow?.authorizations?.find(row => row.chatId === paired.chatId)?.boundAt;
          if (prior !== undefined) binding.boundAt = nextBindingGeneration(prior, prior);
          rememberFollowBinding(draft, binding);
        }
        authorizeBindingStatus(draft, appId, paired.chatId);
        f6.onF1Paired(draft, appId, message.senderOpenId, now);
        captureOwner(draft);
      }
      if (outcome.kind !== "pass") {
        hint = wantsHint && !draft.bindings.some(b => b.chatId === message.chatId)
          && !core.suppressUnboundHint(draft, appId, message.chatId, now);
        return;
      }
      let route = core.route(message, draft.bindings);
      if (route.kind === "ignore" && route.reason === "EMPTY" && message.media) {
        route = core.route({ ...message, text: "media" }, draft.bindings);
      }
      hint = wantsHint && route.kind === "ignore" && route.reason === "UNBOUND_CHAT"
        && !core.suppressUnboundHint(draft, appId, message.chatId, now);
      if (route.kind === "dispatch" && stopCommand) {
        if (isStopEventExpired(message.createdAt, now)) return;
        const binding = draft.bindings.find(row => row.chatId === message.chatId)!;
        draft.stopRequests = rememberStopRequest(draft.stopRequests ?? [], appId, m.messageId, now);
        stopRequest = { agentId: binding.agentId, ownerOpenId: binding.ownerOpenId, boundAt: binding.boundAt };
        return;
      }
      if (route.kind !== "dispatch" || draft.jobs.some(j => j.id === m.messageId)) return;
      const sessionBinding = draft.bindings.find(row => row.chatId === message.chatId);
      if (sessionBinding) {
        const scope = groupNewSessionCommand(message, source.botOpenId(), sessionBinding, appId);
        if (scope !== undefined) {
          if (scope) newSessionRequest = { scope, data: newSessionCommandCard(prefs.locale(), draft, scope) };
          return;
        }
      }
      // A locked owner passes P9 even for a live code. Keep that credential out of job text.
      if (candidateHash && draft.pairings.some(pair => pair.codeHash === candidateHash)) return;
      if (isGroupStatusCommand(message.text)) {
        const binding = draft.bindings.find(row => row.chatId === message.chatId);
        if (!binding) return;
        // Authorize before taking the rate slot, refreshing Paseo or recording a send intent.
        const authorizationGeneration = groupStatusAuthorization(appId, binding);
        if (authorizationGeneration === null) {
          logDiagnostic("G_NOT_AUTHORIZED", { operation: "status.unauthorized" });
          return;
        }
        if (hasGroupStatusReply(draft.groupStatusReplies ?? [], appId, message.messageId, now)) return;
        if (!groupStatus.allow(message.chatId)) {
          statusLimited = true;
          return;
        }
        statusRequest = {
          scope: {
            appId, chatId: message.chatId, agentId: binding.agentId,
            ownerOpenId: binding.ownerOpenId, authorizationGeneration,
            generation: token, signal: session.signal,
          },
          messageId: message.messageId,
          send: (text, key) => source.sendText(message.chatId, text, core.cardUuid(key, 0)),
        };
        draft.groupStatusReplies = rememberGroupStatusReply(draft.groupStatusReplies ?? [],
          { appId, messageId: message.messageId }, now);
        return;
      }
      // A bound operator command opens a declared G4 card instead of creating a Paseo job.
      const commandBinding = draft.bindings.find(row => row.chatId === message.chatId);
      if (commandBinding && extensions) {
        const matched = extensions.matchCommand({ text: message.text, appId, binding: commandBinding });
        if (matched) {
          command = matched;
          return;
        }
      }
      agent = route.agentId;
      const binding = draft.bindings.find(entry => entry.chatId === message.chatId);
      if (message.media) {
        // G1: media stays disabled unless the operator declaration grants the
        // current binding generation.
        if (!binding || !deps.mediaCapabilities?.approve(binding, appId, "receive_media")) {
          agent = undefined; mediaDenied = true; return; }
        queuedMedia = true;
      }
      if (chatQueueFull(agentQueue(draft.jobs, agent), message.chatId)) {
        agent = undefined;
        queueFull = true;
        return;
      }
      if (draft.jobs.length === 200) {
        const completed = draft.jobs.findIndex(j => j.reply?.state === "sent" || j.reply?.state === "failed");
        const stoppedDone = draft.jobs.findIndex(j =>
          isTerminal(j) && (j.card === null || j.card.closed));
        const stopped = draft.jobs.findIndex(isTerminal);
        const evict = completed >= 0 ? completed : stoppedDone >= 0 ? stoppedDone : stopped;
        if (evict >= 0) {
          const [removed] = draft.jobs.splice(evict, 1); evictedJobId = removed.id;
          if (stopLatches.has(removed.id) || stopCleanups.has(removed.id)) evictedStop = removed.id;
        }
      }
      const job = core.createJob(message, agent, now);
      job.boundAt = binding?.boundAt ?? null;
      job.appId = appId;
      job.ownerOpenId = binding?.ownerOpenId;
      draft.jobs.push(message.media && binding ? { ...job, media: newInboundMedia(message.media, appId, binding) } : job); if (m.chatType === "p2p") createdPrivateJobId = job.id; else if (m.chatType === "group") createdGroupJobId = job.id;
    }); if (evictedJobId) { replyFollowUps.forget(evictedJobId); threadDestinations.forget(evictedJobId); } if (accepting && generation === token) { if (createdPrivateJobId) replyFollowUps.rememberPrivate(createdPrivateJobId); if (createdGroupJobId) threadDestinations.remember(createdGroupJobId, m); } await persistOwnerUnion(store, ownerUnion, pendingUnion, () => accepting && generation === token); };
    const writesIdentity = m.chatType === "p2p" || candidateHash !== null;
    await (deps.withIdentityLock && writesIdentity ? deps.withIdentityLock(receiveUpdate) : receiveUpdate());
    if (newSessionRequest) {
      const request = newSessionRequest as { scope: Binding; data: object };
      const beforePost = () => accepting && generation === token &&
        matchesSessionBinding(store.get().bindings.find(row => row.chatId === message.chatId), request.scope);
      if (beforePost()) await source.sendCard(message.chatId, request.data, core.cardUuid("new-session:" + message.messageId, 0), { beforePost });
      return;
    }
    if (stopRequest !== null) {
      if (!live) {
        if (accepting && generation === token) earlyStops.push({ message, request: stopRequest, token });
        return;
      }
      if (generation === token) void runStop(message, stopRequest, token);
      return;
    }
    if (command && token === generation) {
      void extensions?.openCommand(command, session.signal).catch(() => logDiagnostic("INTERNAL", { operation: "g4.command" }));
    }
    if (agent && token === generation) {
      schedule(agent);
      statusLane?.kick(m.messageId);
      if (queuedMedia && deps.statusCards === false) {
        whenLive(token, active => active.notify(message.chatId, texts().mediaQueued, "media:" + m.messageId));
      }
    }
    if (queueFull && token === generation) {
      void deliverStopNotice({ source, chatId: message.chatId, text: texts().queueFull, key: "queue:" + m.messageId,
        tone: "info", message, clock, signal: session.signal, stillCurrent: () => accepting && generation === token });
    }
    if (mediaDenied && token === generation) { logDiagnostic("G_NOT_AUTHORIZED", { operation: "media.receive" });
      whenLive(token, active => active.mediaDenied(message.chatId, "media-denied:" + m.messageId)); }
    if (statusRequest && token === generation) void groupStatus.run(statusRequest);
    if (statusLimited) logDiagnostic("G_BUSY", { operation: "status.command" });
    if (outcome) announce(outcome, hint, message, token);
    if (evictedStop !== undefined) await releaseStopIntent(evictedStop, token);
  }
  async function runStop(message: NormalizedMessage, request: StopRequest, token: number, targetJobId?: string, priorityJobId?: string): Promise<void> {
    if (queueStops.has(request.agentId)) {
      if (targetJobId === undefined) {
        const signal = session.signal;
        const stillCurrent = () => live && generation === token &&
          matchesStopBinding(store.get().bindings.find(row => row.chatId === message.chatId), { chatId: message.chatId, ...request });
        await deliverStopNotice({ source: channel, chatId: message.chatId, text: texts().stopChanged, key: "stop:" + message.messageId,
          tone: "info", message, clock, signal, stillCurrent });
      }
      return;
    }
    queueStops.set(request.agentId, resumableJobs().find(job => job.agentId === request.agentId)?.id);
    try {
      await stopChat(message, request, token, targetJobId, priorityJobId);
    } catch {
      if (generation === token) logDiagnostic("INTERNAL", { operation: "stop" });
    } finally {
      if (generation === token) {
        queueStops.delete(request.agentId);
        wakeAgent(request.agentId);
      }
    }
  }

  async function stopChat(message: NormalizedMessage, request: StopRequest, token: number, targetJobId?: string, priorityJobId?: string): Promise<void> {
    const connection = port;
    const stopSnapshot = connection?.stopSnapshot;
    const turnOf = connection?.turnOf;
    const turnOrigin = connection?.turnOrigin;
    const cancelAgent = connection?.cancelAgent;
    const signal = session.signal;
    const binding: Binding = {
      chatId: message.chatId, ownerOpenId: request.ownerOpenId, agentId: request.agentId, boundAt: request.boundAt,
    };
    const stillCurrent = () => {
      if (!live || !accepting || generation !== token || signal.aborted) return false;
      const fresh = store.get().bindings.find(row => row.chatId === binding.chatId);
      return matchesStopBinding(fresh, binding);
    };
    const matches = (job: Job) => job.chatId === binding.chatId && !isTerminal(job) &&
      jobBindingCurrent(job) && core.jobMatchesBinding(job, binding);
    const queue = agentQueue(store.get().jobs, binding.agentId).filter(job => !isTerminal(job));
    let cancelled: string[] = [];
    if (!priorityJobId && queue.slice(1).some(matches)) {
      await store.update(draft => {
        if (!stillCurrent()) return;
        const result = cancelQueuedJobs(draft.jobs, agentQueue(draft.jobs, binding.agentId).filter(job => !isTerminal(job)),
          job => job.id !== targetJobId && matches(job), clock.now());
        draft.jobs = result.jobs;
        cancelled = result.cancelled;
      });
      for (const id of cancelled) statusLane?.kick(id);
      if (queue[0] && matches(queue[0])) statusLane?.recordQueueCancellation(targetJobId ?? queue[0].id, cancelled.length);
    }
    const pendingTarget = targetJobId ?? (cancelled.length && queue[0] && matches(queue[0]) ? queue[0].id : undefined);
    const hasPending = pendingTarget !== undefined && store.get().jobs.some(j => j.id === pendingTarget && j.dispatch === "pending"); if (!hasPending && (!connection || !stopSnapshot || !turnOf || !cancelAgent)) {
      if (targetJobId === undefined) void deliverStopNotice({ source: channel, chatId: message.chatId, text: texts().stopChanged, key: "stop:" + message.messageId, tone: "info", message, clock, signal, stillCurrent }); else statusLane?.markStopUncertain(targetJobId);
      return Promise.resolve();
    }
    let cancelInvoked = false;
    const agent: StopAgent = {
      stopSnapshot: (id, active) => (connection && stopSnapshot ? stopSnapshot.call(connection, id, active) : Promise.resolve(null)),
      turnOf: (id, after, requestId, active) => (connection && turnOf ? turnOf.call(connection, id, after, requestId, active) : Promise.resolve(null)),
      ...(connection && turnOrigin ? {
        turnOrigin: (id, after, requestId, active) => turnOrigin.call(connection, id, after, requestId, active),
      } : {}),
      cancelAgent: (id, active) => {
        cancelInvoked = true;
        return connection && cancelAgent ? cancelAgent.call(connection, id, active) : Promise.reject(new UserFacingError("STOPPED"));
      },
    };
    let stopOutcome: StopPersistOutcome = "marked";
    let intent: PendingStop | undefined;
    function checkTarget(job: Job): StopResult | null {
      const current = store.get().jobs.find(row => row.id === job.id);
      if (!current || isTerminal(current) || current.legacyResult !== undefined ||
          current.reply?.state === "failed" || !jobBindingCurrent(current) || !core.jobMatchesBinding(current, binding)) return "stopChanged";
      if (current.reply?.state !== "sent") return null;
      stopOutcome = "alreadyReplied";
      return "stopDone";
    }
    async function prepareIntent(job: Job, turnId?: string): Promise<StopResult | null> {
      if (!stillCurrent() || stopPreparing.has(job.id) || stopLatches.has(job.id)) return "stopChanged";
      const blocked = checkTarget(job);
      if (blocked) return blocked;
      stopPreparing.add(job.id);
      const entry = { jobId: job.id, binding, turnId };
      try {
        await savePendingStop(deps.root, entry);
        if (generation !== token) return "stopChanged";
        forgetStopCleanup(job.id);
      } catch {
        logDiagnostic("INTERNAL", { operation: "stop.journal" });
        return "stopRecordFailed";
      } finally {
        if (generation === token) {
          stopPreparing.delete(job.id);
          scheduleStopCleanup(job.id, token);
        }
      }
      stopLatches.set(job.id, "inFlight");
      intent = entry;
      return null;
    }
    const readJobs = () => store.get().jobs.filter(job => job.chatId === binding.chatId && !isTerminal(job) && jobBindingCurrent(job) && core.jobMatchesBinding(job, binding) && (!targetJobId || job.id === targetJobId));
    return executeStop({ binding, jobs: readJobs(), agent, clock, signal, stillCurrent, ...(pendingTarget ? { stopPending: job => stopSinglePending(job, binding, token, priorityJobId), reloadJobs: readJobs } : {}),
      prepareCancel: prepareIntent,
      checkCancel: checkTarget,
      onStopped: async job => {
        if (!intent) {
          const blocked = await prepareIntent(job);
          if (blocked) return blocked;
        }
        if (!stillCurrent() || !intent) return "stopChanged";
        const entry = intent;
        intent = undefined;
        stopLatches.set(job.id, "terminal");
        wakeAgent(job.agentId);
        stopOutcome = await settleStop(job, entry, token, priorityJobId);
        if (stopOutcome === "unpersisted" && stillCurrent()) kickAgentCards(job.agentId, job.id);
      },
    })
      .then(async result => {
        if (intent && live && generation === token) {
          if (cancelInvoked && result === "stopUncertain") {
            await releaseStopIntent(intent.jobId, token);
          } else if (cancelInvoked) {
            stopLatches.set(intent.jobId, "terminal");
            scheduleStopRecovery(intent, token, false);
            wakeAgent(binding.agentId);
          } else if (stillCurrent()) {
            await releaseStopIntent(intent.jobId, token);
            wakeAgent(binding.agentId);
          } else {
            stopLatches.set(intent.jobId, "terminal");
          }
        }
        if (!stillCurrent()) return;
        // An idle host snapshot does not settle a submission still in flight.
        if (priorityJobId && result === "stopIdle" &&
            agentQueue(store.get().jobs, binding.agentId).some(job => job.id === targetJobId)) {
          result = "stopUncertain";
        }
        const uncertainId = targetJobId ?? intent?.jobId ?? (result === "stopUncertain" ? (readJobs().find(j => j.dispatch === "sending" || j.dispatch === "sent")?.id ?? readJobs()[0]?.id) : undefined);
        if (uncertainId && (result === "stopUncertain" || (targetJobId !== undefined && (result === "stopRecordFailed" || result === "stopUnverified")))) statusLane?.markStopUncertain(uncertainId, targetJobId !== undefined && result === "stopUnverified");
        if (priorityJobId && (result === "stopIdle" || stopOutcome === "alreadyReplied")) {
          await store.update(draft => {
            if (stillCurrent()) draft.jobs = promoteQueuedJob(draft.jobs, binding.agentId, priorityJobId);
          });
          kickAgentCards(binding.agentId, priorityJobId);
        }
        if (targetJobId !== undefined) return;
        const text = result === "stopDone" && stopOutcome === "alreadyReplied"
          ? texts().stopDoneReplied : result === "stopDone" && stopOutcome === "unpersisted"
            ? texts().stopDoneUnpersisted : stopReceipt(result, texts(), cancelled.length);
        await deliverStopNotice({ source: channel, chatId: message.chatId, text, key: "stop:" + message.messageId, tone: stopTone(result), message, clock, signal, stillCurrent });
      })
      .catch(() => {
        if (stillCurrent()) logDiagnostic("INTERNAL", { operation: "stop" });
      });
  }
  let notices: ReturnType<typeof createNotices> | undefined;
  function whenLive(token: number, action: (active: NonNullable<typeof notices>) => void) {
    const deliver = () => {
      if (live && generation === token && notices) action(notices);
    };
    // The socket can deliver an event before start() resolves.
    if (accepting && !live && generation === token) void startup?.then(deliver);
    else deliver();
  }
  function announce(outcome: Outcome, hint: boolean, message: NormalizedMessage, token: number) {
    const { chatId, messageId } = message;
    const key = "notice:" + messageId;
    whenLive(token, active => {
      if (outcome.kind === "paired") {
        active.notify(chatId, texts().pairSuccess, key, undefined, "ok");
        if (outcome.previous && outcome.previous.chatId !== chatId) {
          active.notify(outcome.previous.chatId, texts().pairMoved, key + ":moved");
        }
      } else if (outcome.kind === "pass") {
        if (hint) active.hint(chatId, "hint:" + messageId, message.chatType);
      } else {
        switch (outcome.reason) {
          case "CHAT_TAKEN": active.notify(chatId, texts().chatTaken, key, undefined, "warn"); break;
          case "BINDING_LIMIT": active.notify(chatId, texts().bindingLimit, key, undefined, "warn"); break;
          case "INVALID": if (hint) active.notify(chatId, texts().pairInvalid, key, undefined, "warn"); break;
          case "LOCKED_NOW": if (hint) active.notify(chatId, texts().pairLocked, key, undefined, "warn"); break;
          case "F6_ACTIVE":
          case "LOCKED": break;
        }
      }
    });
  }
  async function membership(event: MembershipEvent, token: number, appId: string) {
    if (!accepting || generation !== token) throw new UserFacingError("STOPPED");
    const key = "event:" + event.eventId;
    if (key.length > 128) {
      logDiagnostic("FEISHU_REJECTED", { reason: "event_shape" });
      return;
    }
    let hint = false;
    let cancelOpId: string | null = null;
    await store.update(draft => {
      if (core.isSeen(draft.seen, key)) return;
      draft.seen = core.remember(draft.seen, key);
      if (event.kind === "bot_removed") {
        removeBinding(draft, event.chatId);
        cancelOpId = f6.onBotRemoved(draft, appId, event.chatId, clock.now());
      } else {
        hint = !draft.bindings.some(binding => binding.chatId === event.chatId)
          && !core.suppressUnboundHint(draft, appId, event.chatId, clock.now());
      }
    });
    if (cancelOpId && generation === token) f6.cancelOperation(cancelOpId);
    if (hint) whenLive(token, active => active.hint(event.chatId, "hint:" + key));
  }
  function removeBinding(draft: PluginState, chatId: string): boolean {
    const result = core.removeBinding(draft, chatId);
    Object.assign(draft, result.state);
    if (result.removed && followScoped(chatId, draft)) rememberFollowBinding(draft, result.removed);
    if (result.removed !== null) approvalLane?.clearAllAutoAllow(); return result.removed !== null;
  }

  function requireLoaded() {
    if (!loaded || stopping || state === "stopped") throw new UserFacingError("STOPPED");
  }
  const pairing = {
    async create(agentId: string) {
      if (stopping) throw new UserFacingError("STOPPED");
      if (state !== "running" || !port) {
        if (state === "starting" && channel) throw new UserFacingError("FEISHU_UNAVAILABLE");
        throw new UserFacingError(state === "not_configured" ? "NOT_CONFIGURED" : code ?? "STOPPED");
      }
      if (port.connected?.() === false) throw new UserFacingError("PASEO_UNAVAILABLE");
      const signal = session.signal;
      const token = generation;
      let snapshot;
      try {
        snapshot = await port.snapshot(agentId, signal);
      } catch (error) {
        if (!live || generation !== token) throw new UserFacingError("STOPPED");
        if (isConnectionError(error)) throw new UserFacingError("PASEO_UNAVAILABLE");
        throw error;
      }
      if (!live || generation !== token) throw new UserFacingError("STOPPED");
      if (!snapshot || snapshot.archived) throw new UserFacingError("AGENT_GONE");
      let raw = "";
      const saved = await store.update(draft => {
        const now = clock.now();
        for (let attempt = 0; attempt < 5; attempt++) {
          raw = generatePairCode();
          try {
            Object.assign(draft, core.addPairing(draft, { agentId, codeHash: hashPairCode(raw) }, now));
            return;
          } catch (error) {
            if (!(error instanceof Error && error.message === "DUPLICATE_CODE")) throw error;
          }
        }
        throw new UserFacingError("INTERNAL");
      });
      return { pairCode: core.formatPairCode(raw), expiresAt: saved.pairings.find(p => p.agentId === agentId)!.expiresAt };
    },
    async cancel(agentId: string) {
      requireLoaded();
      let removed = false;
      await store.update(draft => {
        const result = core.cancelPairing(draft, agentId, clock.now());
        Object.assign(draft, result.state);
        removed = result.removed;
      });
      return { removed };
    },
    async list() {
      requireLoaded();
      const current = store;
      const data = store.get();
      const names = live ? await groups?.lookup(data.bindings.map(row => row.chatId)) : undefined;
      requireLoaded();
      if (store !== current) throw new UserFacingError("STOPPED");
      return { bindings: data.bindings.map(({ chatId, agentId, ownerOpenId, boundAt }, i) =>
        ({ chatId, agentId, ownerOpenId, boundAt, chatName: names?.[i] ?? null })),
        pairings: core.pairingsView(data, clock.now()) };
    },
    async remove(chatId: string) {
      requireLoaded();
      let removed = false;
      await store.update(draft => {
        removed = removeBinding(draft, chatId);
      });
      return { removed };
    },
  };
  async function connect(signal: AbortSignal): Promise<Port> {
    if (deps.connect) return deps.connect(signal);
    const conn = await connectLocalDaemon(deps.home, { signal, clientId: channelAppId ? 'feishu-bots:' + channelAppId : undefined });
    return {
      ...createAgentPort(conn, { clock }),
      modelName: async agentId => (await within(conn.api.agents.ref(agentId).refresh(), 8000, signal))?.agent.model || "-",
      connected: conn.connected,
      uploadFile: conn.uploadFile,
      close: conn.close,
    };
  }
  async function connectWithRetry(signal: AbortSignal): Promise<Port> {
    let delay = 5000;
    for (;;) {
      signal.throwIfAborted();
      try {
        return await connect(signal);
      } catch {
        signal.throwIfAborted();
        code = "PASEO_UNAVAILABLE";
        reportConnectionFailure();
        await wait(delay, signal, clock);
        delay = Math.min(60_000, delay * 2);
      }
    }
  }
  let readyDeadline: unknown;
  function clearReadyDeadline() {
    if (readyDeadline !== undefined) clock.clearTimeout(readyDeadline);
    readyDeadline = undefined;
  }
  async function startSession(token: number) {
    const signal = session.signal;
    const current = () => generation === token && !stopping && state !== "stopped";
    let failure: ErrorCode = "INTERNAL";
    try {
      if (storage) {
        const prepared = await storage();
        if (!current()) return;
        store = prepared.state;
      }
      await prefs.start(signal, clock);
      if (!current()) return;
      await store.load();
      if (!current()) return;
      await migrateRootUnion(current);
      if (!current()) return;
      if (!current()) return;
      const pendingStops = await loadPendingStops(deps.root);
      if (!current()) return;
      for (const entry of pendingStops) stopLatches.set(entry.jobId, "terminal");
      loaded = true;
      const declaration = await loadFollowDeclaration(deps.root, signal);
      if (!current()) return;
      followDeclaration = declaration;
      if (followDeclaration.status === "invalid") {
        logDiagnostic(followDeclaration.diagnostic.code, { operation: followDeclaration.diagnostic.operation });
      }
      try {
        await deps.mediaCapabilities?.load(current);
      } catch {
        if (current()) logDiagnostic("INTERNAL", { operation: "media.capabilities" });
      }
      if (!current()) return;
      let mediaRemaining = false;
      try {
        mediaRemaining = (await mediaFiles.cleanupDetailed(clock.now(), current)).remaining > 0;
      } catch {
        if (current()) logDiagnostic("INTERNAL", { operation: "media.cleanup" });
      }
      if (!current()) return;
      const cred = await readSecret();
      if (!current()) return;
      if (cred) await syncStatusApp(cred.appId, current);
      if (!current()) return;
      const startIdentity = () => f6.onSessionStart(token, store, cred?.appId ?? null, current);
      await (deps.withIdentityLock ? deps.withIdentityLock(startIdentity) : startIdentity());
      if (!current()) return;
      if (!cred) { state = "not_configured"; return; }
      if (deps.claimApplication) {
        const release = await deps.claimApplication(cred.appId);
        if (!current()) { await release(); return; }
        releaseApp = release;
      }
      channelAppId = cred.appId;
      // G5: adopt legacy rows into the current binding generation so effects
      // can always be fenced. Legacy approvals with no generation stay closed.
      await store.update(draft => {
        if (!current()) throw new UserFacingError("STOPPED");
        for (const job of draft.jobs) {
          if (job.boundAt == null) {
            const binding = draft.bindings.find(entry => entry.chatId === job.chatId && entry.agentId === job.agentId);
            if (binding) job.boundAt = binding.boundAt;
          }
          if (job.appId == null) job.appId = cred.appId;
          if (job.ownerOpenId == null) {
            const binding = draft.bindings.find(entry => entry.chatId === job.chatId && entry.agentId === job.agentId);
            if (binding) job.ownerOpenId = binding.ownerOpenId;
          }
        }
        for (const approval of draft.approvals) {
          if (approval.boundAt != null && approval.appId == null) approval.appId = cred.appId;
        }
      });
      if (!current()) return;
      const jobs = store.get();
      for (const job of resumableJobs(jobs)) waitingAgents.add(job.agentId);
      for (const job of jobs.jobs.filter(plannedInterrupt)) waitingAgents.add(job.agentId);
      failure = "PASEO_UNAVAILABLE";
      const connection = await connectWithRetry(signal);
      if (!current()) { await connection.close(); return; }
      port = connection;
      code = null;
      if (!await connection.receiptsSupported()) throw new UserFacingError(failure);
      if (!current()) return;
      failure = "FEISHU_UNAVAILABLE";
      let source: FeishuChannel;
      if (deps.channel) {
        source = deps.channel(cred);
      } else {
        const feishu = await feishuDeps();
        if (!current()) return;
        source = new FeishuChannel(cred, feishu, !!deps.claimApplication);
      }
      channel = source;
      channelAppId = cred.appId;
      const cardExtensions = createExtensions({
        root: deps.root, pinPermissionNotice: true,
        store: () => store,
        readSession: readF7Session,
        texts,
        clock,
        nowMs: monotonic,
        random,
        ...(deps.cardBudget ? { budget: deps.cardBudget } : {}),
        log: logDiagnostic,
      });
      await cardExtensions.start(signal);
      if (!current()) {
        await cardExtensions.stop();
        return;
      }
      extensions = cardExtensions;
      groups = chatNames(source, clock);
      accepting = true;
      notices = createNotices(createThreadedNoticeChannel(source, () => store.get(), threadDestinations), clock, () => live && token === generation, texts);
      const operations = operationsForLegacy(store);
      let sessionSetup: typeof setupService;
      if (operations && deps.managementAvailable?.()) {
        const controller = new AbortController();
        setupAbort = controller;
        try {
          const registerApp = deps.setupRegisterApp ?? createRegistrationAdapter(await loadLark(), controller.signal);
          if (!current()) return;
          const service = await createSetupService({ appId: cred.appId, locale: prefs.locale(), store: operations,
            signal: controller.signal, now: () => Date.parse(clock.now()),
            management: deps.managementService?.(),
            managementSettings: deps.managementSettings,
            identity: () => deps.managementAvailable?.() && live && generation === token ? store.get().verifiedFeishuIdentity : null,
            config: async () => ({ directories: await readBotDirsConfig({ readText: name => readFile(join(deps.root, name), "utf8") }) }),
            send: (owner, card) => source.sendPrivateCard(owner, card, randomUUID()),
            update: async (messageId, card) => { const result = await source.patchCard(messageId, card); if (result.kind !== "sent") throw new Error("Card update unconfirmed"); },
            registerApp, onRegistrationSettled: deps.onProvisionRegistrationSettled,
            withIdentityLock: deps.withIdentityLock,
            assertAppAvailable: deps.assertRegistrationApp,
            secrets: appId => {
              if (deps.provisionSecrets) return deps.provisionSecrets(appId);
              let app = setupStorage.get(appId);
              if (!app) { app = assembleStorage(deps.root, appId); setupStorage.set(appId, app); }
              return app.secrets;
            },
          });
          if (!current()) {
            await service.stop();
            return;
          }
          setupService = sessionSetup = service;
          setupState = "ready";
        } catch (error) {
          if (!current()) return;
          controller.abort();
          setupAbort = undefined;
          setupState = "needs_reconciliation";
          const rawCode = error instanceof Error && "code" in error && typeof error.code === "string" ? error.code : "";
          const errorCode = /^[A-Z0-9_]{1,40}$/.test(rawCode) ? rawCode : "UNKNOWN";
          logDiagnostic("INTERNAL", { operation: "bot.setupRecovery", errorCode });
        }
      }
      let ready = false;
      function connectionChanged(next: ConnectionState) {
        if (!accepting || !current()) return;
        connectionState = next;
        ready = next === "ready";
        if (ready) {
          clearReadyDeadline();
          code = null;
        } else if (next === "lost" || next === "failed") {
          clearReadyDeadline();
          code = "FEISHU_UNAVAILABLE";
        }
        if (live) state = ready ? "running" : "starting";
      }
      const activeSetup = sessionSetup;
      try {
        await source.start(
          m => receive(m, token, source, cred.appId),
          event => membership(event, token, cred.appId),
          connectionChanged,
          (action: CardAction) => {
            const value = action.value;
            if (activeSetup && (activeSetup.ownsManagementCard(action.messageId, value) || value && typeof value === "object" && "action" in value &&
                (value.action === "new_bot_submit" || value.action === "new_bot_cancel" || value.action === "new_bot_prompt" || value.action === "bot_settings"))) return activeSetup.action(action);
            if (isNewSessionAction(value) || deps.approvals === true || deps.statusCards !== false || activeSetup) return cardAction(action, token);
            return Promise.resolve({});
          },
          undefined,
          activeSetup ? event => activeSetup.menu(event) : undefined,
          activeSetup || deps.withIdentityLock ? cred.appId : undefined,
        );
      } finally {
        // An injected factory can reuse the channel for the next startup.
        if (!current() && (channel !== source || stopping)) await source.stop();
      }
      if (!current()) return;
      bot = source.botName() ?? bot;
      try {
        await noticeManager.resume();
      } catch {
        if (current()) logDiagnostic("INTERNAL", { operation: "notices.resume" });
      }
      if (!current()) return;
      live = true;
      state = ready ? "running" : "starting";
      for (const entry of pendingStops) void recoverStop(entry, token);
      f6.onSessionLive(token, store, source, connection, cred.appId, signal);
      void follow.flush().catch(() => logDiagnostic("INTERNAL", { operation: "follow.summary" }));
      noticeManager.kick();
      for (const item of earlyStops.splice(0)) {
        if (item.token === generation && live) runStop(item.message, item.request, item.token);
      }
      if (!ready && code === null) {
        readyDeadline = clock.setTimeout(() => {
          if (!current()) return;
          if (live && !ready) code = "FEISHU_UNAVAILABLE";
          readyDeadline = undefined;
        }, 15_000);
      }
      for (const id of waitingAgents) schedule(id);
      waitingAgents.clear();
      mediaCleanupUnsubscribe?.();
      mediaCleanupUnsubscribe = onMediaSaved(deps.root, () => {
        if (live && generation === token) scheduleMediaCleanup(token);
      });
      if (mediaRemaining && live && generation === token) scheduleMediaCleanup(token);
      const limiter = deps.cardLimiter ?? (deps.approvals === true ? createRateLimiter(clock) : undefined);
      noteSender = createNoteSender(source, limiter);
      if (deps.statusCards !== false) {
        const reader = deps.streaming === true ? createPreviewReader({
          port: connection,
          clock,
          isActive: () => live && generation === token,
          onChange: id => statusLane?.kick(id),
        }) : undefined;
        previewReader = reader;
        statusLane = createStatusLane({
          store,
          channel: createThreadedStatusChannel(source, () => store.get(), threadDestinations),
          clock,
          texts,
          progressOf: id => settledProgress(progressMap.get(id) ?? null, id),
          questionFallbackOf: id => questionFallback.labels(id, texts()),
          isActive: () => live && generation === token,
          ...(limiter ? { limiter } : {}),
          timeZone: deps.timeZone,
          ...(reader ? { streaming: true, previewOf: (id: string) => reader.previewOf(id) } : {}),
          isStopped,
          isStopInFlight: id => stopLatches.get(id) === "inFlight" || cardStopInFlight.has(id), onCardCreated: (id, mid) => { liveStopCards.set(id, mid); }, onCardClosed: id => { liveStopCards.delete(id); progressMap.delete(id); }, ...(deps.cardBudget ? { cardBudget: deps.cardBudget, appId: () => channelAppId, budgetNow: deps.monotonic ?? (deps.clock ? () => Date.parse(clock.now()) : () => performance.now()) } : {}),
          onCreateFailed: job => {
            const current = resumableJobs().find(row => row.id === job.id);
            if (current?.media && current.reply === null && current.turnEnded === undefined &&
                !stopPreparing.has(current.id) && !stopLatches.has(current.id) &&
                mediaStillCurrent(current.media) && jobBindingCurrent(current)) {
              whenLive(token, active => active.notify(current.chatId, texts().mediaQueued, "media:" + current.id));
            }
          },
        });
        for (const job of store.get().jobs) {
          if (!job.card?.closed || core.shouldCollapsePreview(job)) statusLane.kick(job.id);
        }
      }
      if (limiter && deps.approvals === true) {
        const rawGate = limiter.gate();
        approvalLane = createApprovalLane({
          store,
          channel: {
            sendCard: async (chatId, card, uuid) => {
              const id = uuid.startsWith("ap:") ? uuid.slice(3) : null;
              const allowed = () => {
                const row = id === null ? undefined : store.get().approvals.find(entry => entry.id === id);
                return live && generation === token && row?.state === "sending" && approvalBindingCurrent(row);
              };
              const approval = id === null ? undefined : store.get().approvals.find(entry => entry.id === id); const result = await sendGuardedCard(chatId, card, uuid, allowed, approval ? threadDestinations.get(approval.jobId) : undefined);
              return result === "cancelled" ? { kind: "rejected", code: "STOPPED" } : result;
            },
            patchCard: (messageId, card) => source.patchCard(messageId, card),
          },
          port: {
            respondPermission: async (agentId, requestId, reply, signal) => { const approval = store.get().approvals.find(entry => entry.agentId === agentId && entry.requestId === requestId); return approval && approvalBindingCurrent(approval) ? connection.respondPermission(agentId, requestId, reply, signal) : { kind: "gone" }; },
            respondAutoAllow: async (jobId, agentId, requestId, reply, signal) => {
              const row = store.get().jobs.find(entry => entry.id === jobId);
              const b = row ? store.get().bindings.find(e => e.chatId === row.chatId) : undefined;
              const ok = row && row.reply === null && !isTerminal(row) && !stopLatches.has(row.id) && b?.agentId === row.agentId && (row.boundAt == null || b.boundAt === row.boundAt) && jobBindingCurrent(row);
              return ok ? connection.respondPermission(agentId, requestId, reply, signal) : { kind: "gone" };
            },
            checkPending: (agentId, requestId, signal) => checkPendingOnPort(connection, agentId, requestId, signal),
          },
          clock,
          logic: {
            render: (approval, meta, q) => isRichQuestionApproval(approval) && (q?.questions || approval.choices.length > 0) ? renderQuestionCard({ approval, questions: q?.questions, answers: q?.answers, thread: q?.thread, texts: texts() }) : core.renderApprovalCard(approval, texts(), meta),
            renderQuestion: (approval, q) => renderQuestionCardOutcome({ approval, questions: q.questions, answers: q.answers, thread: q.thread, texts: texts() }),
            markSent: (approval, result, now) => result.kind === "rejected" && result.code === "STOPPED" ? { ...approval, state: "dropped", nextAt: now } : core.markApprovalSent(approval, result, now),
            markAnswering: core.markAnswering, applyRespond: core.applyRespond, reconcile: core.reconcileApprovals,
            staleText: () => texts().approvalStale, expiredText: () => texts().questionExpired, selectAtLeastOneText: () => texts().questionSelectAtLeastOne, tooLongText: () => texts().questionAnswerTooLong,
          },
          gate: { wait: signal => rawGate.wait(signal).catch(() => {}) },
          isActive: () => live && generation === token,
          isJobCurrent: jobId => { const snap = store.get(); const row = snap.jobs.find(e => e.id === jobId); const b = row ? snap.bindings.find(e => e.chatId === row.chatId) : undefined; return !!row && row.reply === null && !isTerminal(row) && !stopLatches.has(row.id) && b?.agentId === row.agentId && (row.boundAt == null || b.boundAt === row.boundAt) && jobBindingCurrent(row) && resumableJobs(snap).find(j => j.agentId === row.agentId)?.id === row.id; }, threadOf: jobId => threadDestinations.get(jobId), ownerOf: chatId => store.get().bindings.find(e => e.chatId === chatId)?.ownerOpenId ?? null,
          onDropped: approval => schedule(approval.agentId),
        });
        approvalLane.resume();
      }
    } catch (error) {
      if (!current()) return;
      accepting = false;
      connectionState = "failed";
      earlyStops.length = 0;
      code = error instanceof UserFacingError ? error.code : failure;
      if (code === "PASEO_UNAVAILABLE") reportConnectionFailure();
      else logDiagnostic(code);
      if (releaseApp) {
        // A concurrent stop already owns cleanup. Otherwise omit this startup task from the drain.
        if (!stopping) await stop(code);
        return;
      }
      const active = port;
      port = undefined;
      try { await active?.close(); } catch {
        if (current()) logDiagnostic("INTERNAL", { operation: "port.close" });
      } finally {
        if (current()) state = "error";
      }
    }
  }
  function start(): Promise<void> {
    if (stopping) return stopping.then(start);
    if (state === "error" && releaseApp) return stop().then(start);
    if (!startup || state === "error") {
      if (!storage && session.signal.aborted) store = new StateStore({ root: deps.root }); if (!deps.ownerUnion && session.signal.aborted) ownerUnion = new OwnerUnionStore({ root: deps.root });
      session = new AbortController();
      loaded = false;
      followDeclaration = { status: "disabled" };
      state = "starting";
      code = null;
      earlyStops.length = 0;
      f6.onSessionReset();
      startup = startSession(++generation);
    }
    return startup;
  }
  async function shutdown(failure?: ErrorCode) {
    // Leave headroom for timer resolution and synchronous cleanup under the host deadline.
    const deadline = performance.now() + 1700;
    async function settle(operation: Promise<unknown>, name: string, limit = Infinity) {
      try {
        await within(operation, Math.max(0, Math.min(limit, deadline - performance.now())));
      } catch {
        logDiagnostic("INTERNAL", { operation: name });
      }
    }
    clearReadyDeadline();
    if (mediaCleanupTimer !== undefined) clock.clearTimeout(mediaCleanupTimer);
    mediaCleanupTimer = undefined;
    mediaCleanupUnsubscribe?.();
    mediaCleanupUnsubscribe = undefined;
    groups?.stop();
    groups = undefined;
    setupAbort?.abort();
    setupAbort = undefined;
    const setupStopping = setupService?.stop();
    setupService = undefined;
    setupState = "disabled";
    const closed = channel?.stop();
    if (storage) void closed?.catch(() => {});
    const unsubscribed = prefs.stop();
    if (!live) {
      generation++;
      session.abort();
    }
    live = false;
    accepting = false;
    earlyStops.length = 0;
    const pendingF6 = f6.stop();
    const pendingNotices = notices?.stop();
    notices = undefined;
    const pendingG6 = noticeManager.suspend();
    const pendingCards = statusLane?.stop();
    statusLane = undefined;
    const pendingPreview = previewReader?.stop();
    previewReader = undefined;
    const pendingApprovals = approvalLane?.stop();
    approvalLane = undefined;
    const pendingExtensions = extensions?.stop();
    extensions = undefined;
    noteSender = undefined;
    progressMap.clear(); replyFollowUps.reset(); threadDestinations.reset(); questionFallback.clear();
    progressInflight.clear();
    follow.stop();
    for (const timer of timers.values()) clock.clearTimeout(timer);
    timers.clear();
    for (const poll of replyPolls.values()) poll.abort();
    for (const jobId of turnObservers.keys()) unwatchTurn(jobId);
    for (const timer of stopPersistTimers.values()) clock.clearTimeout(timer);
    stopPersistTimers.clear();
    for (const jobId of stopCleanups.keys()) forgetStopCleanup(jobId);
    if (storage) {
      await settle(Promise.resolve(unsubscribed), "preferences.stop");
    } else {
      await settle(Promise.all([closed, unsubscribed]), "channel.stop");
    }
    await settle(Promise.all([...workers.values(), pendingF6, pendingNotices, pendingCards, pendingPreview, pendingApprovals, pendingG6, pendingExtensions, failure ? undefined : startup]), "inflight", 1000);
    generation++;
    stopPersistAttempts.clear();
    stopLatches.clear();
    stopPreparing.clear(); liveStopCards.clear(); cardStopInFlight.clear();
    session.abort();
    if (storage || releaseApp) {
      await setupStopping;
      await Promise.all([...setupStorage.values()].map(async app => { await app.drain(); await app.close(); }));
      setupStorage.clear();
      await port?.close();
      await closed;
      await Promise.all([store.drain(), ownerUnion.drain()]);
      await releaseApp?.();
      releaseApp = undefined;
    } else {
      await settle(Promise.resolve(port?.close()), "port.close");
    }
    // Keep a short part of the total budget for revoking any rename still in flight.
    await settle(Promise.all([store.drain(), ownerUnion.drain()]), "store.drain", Math.max(0, deadline - performance.now() - 100));
    if (!storage) await settle(store.close(), "store.close");
    if (!deps.ownerUnion) await settle(ownerUnion.close(), "ownerUnion.close");
    workers.clear();
    queueStops.clear();
    retries.clear();
    dispatchAttempts.clear();
    sendingBackoffAttempts.clear();
    mediaAttempts.clear();
    mediaFirstSend.clear();
    replyFailures.clear();
    waitingAgents.clear();
    channel = undefined;
    if (!failure) channelAppId = undefined;
    connectionState = failure ? "failed" : "stopped";
    port = undefined;
    startup = undefined;
    state = failure ? "error" : "stopped";
    code = failure ?? null;
  }
  function isStopCardAction(action: CardAction): boolean {
    const value = action.value;
    return typeof value === "object" && value !== null && (value as Record<string, unknown>).action === "stop_job";
  }
  function handleStopCardAction(action: CardAction, token: number): CardActionResponse | null {
    const data = store.get();
    const priority = judgePriorityAction(data.jobs, action);
    if (priority.kind === "forbidden") return { toast: { type: "error", content: texts().queueOwnerOnly } };
    if (priority.kind === "stale") return { toast: { type: "info", content: texts().queueStale } };
    const verdict = priority.kind === "accept"
      ? { kind: "accept" as const, job: priority.head, binding: data.bindings.find(row => row.chatId === action.chatId) }
      : core.judgeStopCardAction(data, action);
    if (verdict.kind === "ignore") return null;
    if (verdict.kind === "forbidden") return { toast: { type: "error", content: texts().approvalForbidden } };
    if (verdict.kind === "ended") return { toast: { type: "info", content: texts().cardStopEnded } };
    const { job, binding } = verdict;
    if (priority.kind === "accept" && (!binding || action.operatorOpenId !== binding.ownerOpenId ||
        !core.jobMatchesBinding(priority.job, binding) || !core.jobMatchesBinding(job, binding) ||
        !jobBindingCurrent(priority.job) || !jobBindingCurrent(job))) {
      return { toast: { type: "info", content: texts().queueStale } };
    }
    if (!binding || !jobBindingCurrent(job) ||
        (priority.kind !== "accept" && liveStopCards.get(job.id) !== action.messageId) ||
        stopLatches.get(job.id) === "terminal") {
      return { toast: { type: "info", content: texts().cardStopEnded } };
    }
    if (queueStops.has(job.agentId) || cardStopInFlight.has(job.id) || stopPreparing.has(job.id) || stopLatches.has(job.id)) {
      return { toast: { type: "info", content: texts().cardStopping } };
    }
    cardStopInFlight.add(job.id);
    const noticeId = "card-stop:" + (++cardStopSeq);
    const synthetic: NormalizedMessage = {
      messageId: noticeId,
      chatId: binding.chatId,
      chatType: "group",
      senderOpenId: action.operatorOpenId,
      senderType: "user",
      text: "",
      mentions: [],
      createdAt: clock.now(),
    };
    const request: StopRequest = {
      ownerOpenId: binding.ownerOpenId,
      agentId: binding.agentId,
      boundAt: binding.boundAt,
    };
    void runStop(synthetic, request, token, job.id, priority.kind === "accept" ? priority.job.id : undefined).catch(() => {
      if (live && generation === token) logDiagnostic("INTERNAL", { operation: "stop" });
    }).finally(() => {
      if (generation === token) {
        cardStopInFlight.delete(job.id);
        statusLane?.kick(job.id);
      }
    });
    return { toast: { type: "info", content: texts().cardStopping } };
  }
  async function stopSinglePending(job: Job, binding: Binding, token: number, priorityJobId?: string): Promise<StopResult | null> {
    let stoppedPending = false;
    let racedToDispatched = false;
    try {
      await store.update(draft => {
        if (!live || !accepting || generation !== token) return;
        const fresh = draft.bindings.find(row => row.chatId === binding.chatId);
        if (!matchesStopBinding(fresh, binding)) return;
        const current = draft.jobs.find(row => row.id === job.id);
        if (!current || isTerminal(current) || !jobBindingCurrent(current) || !core.jobMatchesBinding(current, fresh!)) return;
        if (current.dispatch !== "pending") {
          racedToDispatched = true;
          return;
        }
        current.stoppedAt = clock.now();
        if (priorityJobId) draft.jobs = promoteQueuedJob(draft.jobs, current.agentId, priorityJobId);
        stoppedPending = true;
      });
    } catch {
      if (live && generation === token) logDiagnostic("INTERNAL", { operation: "stop.journal" });
      return live && accepting && generation === token ? "stopRecordFailed" : "stopChanged";
    }
    if (racedToDispatched) return null;
    if (!stoppedPending) return "stopChanged";
    if (generation === token) {
      clearJobDispatchAttempts(job.id);
      kickAgentCards(binding.agentId, job.id);
      wakeAgent(binding.agentId);
    }
    return "stopDone";
  }
  async function migrateRootUnion(current: () => boolean) {
    if (!current()) return;
    const runMigrate = async () => {
      await migrateLegacyOwnerUnion(store, ownerUnion, () => {
        if (!current()) throw new UserFacingError("STOPPED");
      });
      if ((store.get().gCardInstances ?? []).some(entry => entry.pin === "needs_configuration")) {
        const pinConfig = new PinConfigStore({ root: deps.root });
        try {
          await migrateLegacyRootPinConfig(store, pinConfig, () => {
            if (!current()) throw new UserFacingError("STOPPED");
          });
        } finally {
          await pinConfig.close();
        }
      }
    };
    await (deps.withIdentityLock ? deps.withIdentityLock(runMigrate) : runMigrate());
  }
  const prefs = watchPreferences(deps.preferences);
  const texts = () => messages(prefs.locale());
  const follow = createFollowController({
    store: () => store,
    clock,
    texts,
    roleOwned: deps.roleOwned,
    declaration: () => followDeclaration.status === "loaded" ? followDeclaration.declaration : null,
    session: () => {
      if (!live || !accepting || state !== "running" || !channelAppId) return null;
      const appId = channelAppId;
      const token = generation;
      return {
        appId, generation: token,
        check: () => live && accepting && state === "running" && channelAppId === appId && generation === token
          ? null : "STOPPED",
      };
    },
    inspect: async agentId => {
      const active = port;
      if (!active || !live) return null;
      return await active.snapshot(agentId, session.signal);
    },
    notify: (chatId, text, key) => {
      const token = generation;
      whenLive(token, active => active.notify(chatId, text, key));
    },
    notifyBlocked: (chatId, text, key) => {
      const source = channel;
      if (!live || !accepting || !source || channelAppId === undefined) return;
      const binding = store.get().bindings.find(entry => entry.chatId === chatId);
      if (!binding) return;
      const app = channelAppId;
      const allowed = () => {
        if (!live || !accepting || channelAppId !== app) return false;
        const now = store.get().bindings.find(entry => entry.chatId === chatId);
        return now !== undefined && now.ownerOpenId === binding.ownerOpenId &&
          now.agentId === binding.agentId && now.boundAt === binding.boundAt;
      };
      const card = core.renderReply(text)[0];
      void source.sendF7Card(chatId, card, core.cardUuid(key, 0), allowed).catch(() => {
        if (live && accepting) logDiagnostic("INTERNAL", { operation: "follow.blocked" });
      });
    },
    deliver: async (record, text) => {
      const source = channel;
      const token = generation;
      if (!live || !accepting || !source || channelAppId !== record.appId) return "rejected";
      if (!follow.isCurrentBinding(record)) return "rejected";
      const card = core.renderReply(text)[0];
      const uuid = core.cardUuid(record.key, 0);
      const guard = () => live && accepting && generation === token && channelAppId === record.appId &&
        follow.isCurrentBinding(record);
      try {
        const wire = await source.sendF7Card(record.chatId, card, uuid, guard);
        if (wire.kind === "cancelled_before_post") return "rejected";
        if (!live || !accepting || generation !== token || channelAppId !== record.appId) return "unknown";
        const result = wire.result;
        if (result.kind === "sent") return "sent";
        if (result.kind === "rejected") return "rejected";
        if (result.kind === "rate_limited") return "rate_limited";
        return "unknown";
      } catch {
        return "unknown";
      }
    },
    isActive: () => !lifetime.signal.aborted && !session.signal.aborted && !stopping,
  });
  const noticeManager = createNoticeManager({
    root: deps.root,
    clock,
    readSession: readNoticeSession,
    consumers: [...(deps.eventConsumers ?? []), follow.consumer],
    resolveSlot: slotId => follow.resolveBinding(slotId) ?? deps.slotResolver?.(slotId) ?? null,
    ...(deps.noticePollMs === undefined ? {} : { pollMs: deps.noticePollMs }),
  });
  let groups: ReturnType<typeof chatNames> | undefined;
  let bot: string | null = null;
  let credentialVersion = 0;
  const lifetime = new AbortController();
  async function feishuDeps() { return deps.feishu ?? createFeishuDeps(await loadLark()); }
  const mutations = new WriteChain();
  function active() {
    if (lifetime.signal.aborted) throw new UserFacingError("STOPPED");
  }
  function enqueue<T>(operation: () => Promise<T>) {
    return mutations.run(() => { active(); return operation(); });
  }
  async function verify(input: ProbeInput) {
    validateAppId(input.appId);
    const saved = input.appSecret === undefined ? await readSecret() : null;
    const appSecret = input.appSecret ?? (saved?.appId === input.appId ? saved.appSecret : undefined);
    if (!appSecret) throw new UserFacingError("SECRET_REQUIRED");
    const cred = { appId: input.appId, appSecret };
    const adapter = await feishuDeps();
    active();
    const name = await probe(cred, adapter, clock, lifetime.signal);
    active();
    return { cred, name };
  }
  async function restart(afterStop?: () => void | Promise<void>) {
    active();
    await stop();
    active();
    try { await afterStop?.(); }
    finally { if (!lifetime.signal.aborted) void start(); }
  }
  const credentials = {
    async get() {
      const saved = await readSecret();
      if (saved && !credentialsTest.input.safeParse(saved).success) throw new UserFacingError("STORE_CORRUPT");
      return { configured: !!saved, appId: saved?.appId ?? null, secretHint: secretHint(saved), botName: bot };
    },
    async test(input: ProbeInput) {
      const version = credentialVersion;
      const { name } = await verify(input);
      // An explicit probe can succeed even when the local credentials need repair.
      let matchesSavedApp = input.appSecret === undefined; // verify already matched the stored ID in this case.
      if (!matchesSavedApp) {
        try {
          matchesSavedApp = (await readSecret())?.appId === input.appId;
        } catch (error) {
          if (!(error instanceof UserFacingError && error.code === "STORE_CORRUPT")) throw error;
        }
      }
      active();
      if (matchesSavedApp && version === credentialVersion) bot = name;
      return { botName: name };
    },
    save: (input: ProbeInput) => enqueue(async () => {
      const previous = await readSecret().catch(error => {
        if (error instanceof UserFacingError && error.code === "STORE_CORRUPT") return null;
        throw error;
      });
      const { cred, name } = await verify(input);
      const save = async () => {
        active();
        await deps.assertLegacyApp?.(cred.appId);
        if (previous?.appId !== cred.appId) {
          await statusRevocationWrites.run(() => markPendingStatusRevocation(deps.root));
        }
        const owned = await storage?.();
        if (owned) await owned.secrets.write(cred);
        else await writeAppSecret(deps.root, cred);
        await f6.onCredentialsChanged(deps.root, cred.appId, owned?.state);
        credentialVersion++;
        bot = name;
      };
      await restart(() => deps.withIdentityLock ? deps.withIdentityLock(save) : save());
      return { botName: name };
    }),
    clear: () => enqueue(async () => {
      let removed = false;
      const clear = async () => {
        active();
        await statusRevocationWrites.run(() => markPendingStatusRevocation(deps.root));
        const owned = await storage?.();
        removed = owned ? await owned.secrets.delete() : await deleteAppSecret(deps.root);
        await f6.onCredentialsChanged(deps.root, null, owned?.state);
        credentialVersion++;
        bot = null;
      };
      await restart(() => deps.withIdentityLock ? deps.withIdentityLock(clear) : clear());
      return { removed };
    }),
    restart: () => enqueue(() => restart()),
  };
  async function dispose() {
    lifetime.abort();
    await Promise.all([mutations.drain(), stop()]);
    await noticeManager.close();
  }
  function stop(failure?: ErrorCode) {
    if (!stopping) stopping = shutdown(failure).finally(() => { stopping = undefined; });
    return stopping;
  }
  return {
    status, setupStatus: () => setupState, connectionStatus: () => ({ appId: channelAppId, connection: connectionState, hostConnected: port?.connected?.() === true }),
    provisionGeneration: () => generation,
    provisionRegistrationPending: (id: string) => setupService?.registrationPending(id) === true,
    finishProvisionCard(appId: string, messageId: string, card: object, current: () => boolean) {
      const source = channel;
      const token = generation;
      return source?.patchGuardedCard(messageId, card, () =>
        channel === source && generation === token && live && accepting &&
        channelAppId === appId && connectionState === "ready" && current());
    },
    takeProvisionStorage: (appId: string) => {
      const owned = setupStorage.get(appId);
      if (owned) setupStorage.delete(appId);
      return owned;
    },
    modelName: (agentId: string) => port?.modelName?.(agentId) ?? Promise.resolve("-"),
    pairing, credentials, f6: f6.api, readF7Session, readMediaSession, notices: noticeManager, locale: prefs.locale, start, stop, dispose,
    follow: { ...follow, status: () => followDeclaration.status },
    transfer: {
      readSession: readTransferSession, sendCard: sendTransferCard, store: transferStore,
      agent: transferAgent, roleOwned: deps.roleOwned, locale: prefs.locale, slots: { resolve: follow.resolveSlot },
    },
    gCards: {
      deliver: (event: GCardDataEvent): Promise<GCardEventOutcome> =>
        extensions ? extensions.deliver(event, session.signal) : Promise.resolve("unavailable"),
      consume: (delivery: GEventDelivery): Promise<GEventConsumption> =>
        extensions ? extensions.consume(delivery, session.signal) : Promise.resolve("retry"),
    },
  };
}

type Release = () => Promise<void>;
type Role = BotCatalog["apps"][string];
type RoleTarget = NonNullable<Role["target"]>;
type RoleAgent = Pick<AgentPort, "receiptsSupported" | "snapshot" | "agentInfo" | "tail" | "submitted" | "send" | "finalReply" | "permissions" | "permissionsRead" | "respondPermission" | "stopSnapshot" | "turnOf" | "turnOrigin" | "cancelAgent" | "questionFallback"> & Partial<Pick<AgentPort, "progress">>;

async function checkPendingOnPort(
  agent: Pick<AgentPort, "permissions" | "permissionsRead" | "agentInfo">,
  agentId: string,
  requestId: string,
  signal?: AbortSignal,
  fallbackCwd?: string | null,
): Promise<PendingCheckResult> {
  try {
    const read = agent.permissionsRead ? await agent.permissionsRead(agentId, signal) : null;
    const list = read ? read.requests : await agent.permissions(agentId, signal);
    const req = list.find(item => item.requestId === requestId);
    if (!req) return read && read.unreadable > 0 ? { kind: "unknown" } : { kind: "gone" };
    const info = await agent.agentInfo?.(agentId, signal).catch(() => null) ?? null;
    return { kind: "pending", request: req, cwd: fallbackCwd || info?.cwd || null, isLocal: info?.isLocal };
  } catch {
    return { kind: "unknown" };
  }
}

function isRoleGroupChat(data: PluginState, chatId: string): boolean {
  return data.bindings.some(entry => entry.chatId === chatId) ||
    (data.roleSessions ?? []).some(entry => entry.chatId === chatId) ||
    data.groupCreations.some(entry => entry.chatId === chatId);
}

function createRoleQueue(
  appId: string, target: RoleTarget, store: StateStore, agent: RoleAgent,
  source: FeishuChannel, signal: AbortSignal, sidecarRoot: string, pending: PendingStop[],
  mediaCapabilities: MediaCapabilitySource, uploadFile: Port["uploadFile"], statusCardsEnabled: boolean, locale: () => Locale,
  initiallyPaused: boolean, cardLimiter: RateLimiter | undefined, canDispatch: () => boolean,
  extensions?: ReturnType<typeof createExtensions>, injectedClock?: Clock, onDispatchCode?: (next: ErrorCode | null) => void,
  initiallyHeld = false, onOwnerPrivateChat?: (chatId: string) => void, cardBudget?: SharedCardBudget, hostConnected?: () => boolean | undefined,
  closedSessionCard?: (job: Job) => object | undefined,
) {
  let worker: Promise<void> | undefined;
  let replyPoll: AbortController | undefined;
  let retryWait: AbortController | undefined;
  const stopIntents = new Map(pending.map(entry => [entry.jobId, entry]));
  const stopWork = new Set<Promise<void>>();
  const unissuedStops = new Set<string>();
  let paused = initiallyPaused;
  let dispatchHeld = initiallyHeld;
  let releaseWait: (() => void) | undefined;
  let resumeWait = initiallyPaused ? new Promise<void>(resolve => { releaseWait = resolve; }) : undefined;
  let workerAbort: AbortController | undefined;
  async function waitForAdmission() {
    while (paused) {
      signal.throwIfAborted();
      const gate = resumeWait!;
      await new Promise<void>((resolve, reject) => {
        const abort = () => reject(new UserFacingError("STOPPED"));
        signal.addEventListener("abort", abort, { once: true });
        gate.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
        if (signal.aborted) abort();
      });
    }
    signal.throwIfAborted();
  }
  const clock: Clock = injectedClock ?? { ...systemClock, now: () => new Date().toISOString() };
  const questionFallback = createQuestionFallbackRunner(clock, () => store.get().jobs);
  const now = () => clock.now();
  const hash = (values: string[]) => createHash("sha256").update(JSON.stringify(values)).digest("hex");
  const authorized = (data: PluginState) => {
    const identity = data.verifiedFeishuIdentity;
    return canDispatch() && identity?.appId === appId && identity.openId === target.ownerOpenId;
  };
  const bindingGeneration = (data: PluginState, chatId: string) => roleBindingGeneration(data, target.boundAt, chatId);
  const ownsJob = (job: Job) => {
    if (signal.aborted || job.appId !== appId || job.agentId !== target.agentId || job.ownerOpenId !== target.ownerOpenId) return false;
    const data = store.get();
    return authorized(data) && job.boundAt != null && job.boundAt === bindingGeneration(data, job.chatId);
  };
  const allowed = (job: Job) => !paused && ownsJob(job);
  const ownsRunnableJob = (job: Job) => ownsJob(job) && !stopIntents.has(job.id) &&
    store.get().jobs.some(row => row.id === job.id && row.appId === job.appId && row.requestKey === job.requestKey &&
      row.boundAt === job.boundAt && row.ownerOpenId === job.ownerOpenId && !row.stoppedAt && !row.supersededBy);
  const working = (job: Job) => !paused && ownsRunnableJob(job);
  const dispatchAttempts = new Map<string, number>();
  const sendingBackoffAttempts = new Map<string, number>();
  const queueStops = new Map<string, string | undefined>();
  const liveStopCards = new Map<string, string>();
  const cardStopInFlight = new Set<string>();
  let cardStopSeq = 0;
  const replyFollowUps = createReplyFollowUpTracker();
  const threadDestinations = createThreadDestinationMap();
  const clearJobDispatchAttempts = (jobId: string) => { dispatchAttempts.delete(jobId); sendingBackoffAttempts.delete(jobId); };
  let dispatchBackingOffJobId: string | undefined;
  let lastStepDispatchBackoff = false;
  const texts = () => messages(locale());
  const notices = createNotices(createThreadedNoticeChannel(source, () => store.get(), threadDestinations), clock, () => !signal.aborted, texts);
  const mediaFiles = new MediaFileStore({ root: sidecarRoot });
  let uncommittedMedia: { jobId: string; path: string } | undefined;
  async function settleSavedMedia() {
    if (!uncommittedMedia) return;
    const { jobId, path } = uncommittedMedia;
    if (!store.get().jobs.some(row => row.id === jobId && row.media?.path === path)) {
      // A state rename can finish as its fence closes, before the cache updates.
      const persisted = await readJsonStrict(join(sidecarRoot, "state.json"), PluginStateSchema);
      if (!persisted?.jobs.some(row => row.id === jobId && row.media?.path === path)) await mediaFiles.remove(path);
    }
    uncommittedMedia = undefined;
  }
  let mediaCleanupTimer: unknown;
  let mediaCleanup: Promise<void> | undefined;
  function scheduleMediaCleanup() {
    if (signal.aborted) return;
    if (mediaCleanupTimer !== undefined) clock.clearTimeout(mediaCleanupTimer);
    mediaCleanupTimer = clock.setTimeout(() => {
      mediaCleanupTimer = undefined;
      if (signal.aborted) return;
      scheduleMediaCleanup();
      mediaCleanup = mediaFiles.cleanup(now()).then(() => {}).catch(() => {
        if (!signal.aborted) logDiagnostic("INTERNAL", { operation: "role.media.cleanup" });
      });
    }, MEDIA_CLEANUP_INTERVAL_MS);
  }
  const unsubscribeMedia = onMediaSaved(sidecarRoot, scheduleMediaCleanup);
  mediaCleanup = mediaFiles.cleanupDetailed(now()).then(result => {
    if (result.remaining) scheduleMediaCleanup();
  }).catch(() => { if (!signal.aborted) logDiagnostic("INTERNAL", { operation: "role.media.cleanup" }); });
  let activeChatId: string | undefined;
  const mediaAttempts = new Map<string, number>();
  const pendingGroupMedia = createPendingGroupMedia(clock, signal);
  const groupMediaJobs = new Map<string, GroupMediaBatch>();
  const groupAdmission = new WriteChain();
  signal.addEventListener("abort", () => groupMediaJobs.clear(), { once: true });
  const groupMediaAccess = (data: PluginState, chatId: string): { scope: string | null; explicitlyDenied: boolean } | null => {
    if (signal.aborted || !authorized(data) || !isRoleGroupChat(data, chatId)) return null;
    const generation = bindingGeneration(data, chatId);
    if (generation === null) return null;
    const bound = data.bindings.find(row => row.chatId === chatId);
    if (bound && (bound.agentId !== target.agentId || bound.ownerOpenId !== target.ownerOpenId)) return null;
    const candidate = bound ?? { chatId, agentId: target.agentId, ownerOpenId: target.ownerOpenId, boundAt: generation };
    if (!canReceiveGroupMedia(mediaCapabilities, candidate, appId)) {
      const config = mediaCapabilities.snapshot();
      const explicitlyDenied = config.status === "loaded" && config.declaration.appId === appId &&
        config.declaration.bindings.some(entry => entry.chatId === chatId &&
          entry.agentId === candidate.agentId && entry.boundAt === candidate.boundAt);
      return { scope: null, explicitlyDenied };
    }
    return {
      scope: JSON.stringify([appId, chatId, target.agentId, target.ownerOpenId, data.verifiedFeishuIdentity?.verifiedAt,
        generation, bound?.boundAt ?? null]),
      explicitlyDenied: false,
    };
  };
  const groupMediaScope = (data: PluginState, chatId: string) => groupMediaAccess(data, chatId)?.scope ?? null;
  const groupMediaMatches = (job: Job, batch = groupMediaJobs.get(job.id)) =>
    !batch || groupMediaScope(store.get(), job.chatId) === batch.scope;
  const mediaCurrent = (job: Job) => {
    const batch = groupMediaJobs.get(job.id);
    if (batch) return working(job) && groupMediaMatches(job, batch);
    if (!job.media || job.media.appId !== appId || !working(job)) return false;
    const data = store.get();
    const matches = bindingStillMatches(job.media, data.bindings) ||
      (!isRoleGroupChat(data, job.chatId) &&
        job.media.binding.chatId === job.chatId &&
        job.media.binding.agentId === target.agentId &&
        job.media.binding.ownerOpenId === target.ownerOpenId &&
        job.media.binding.boundAt === target.boundAt);
    return matches && mediaCapabilities.approve(job.media.binding, appId, "receive_media") !== null;
  };
  const limiter = cardLimiter ?? createRateLimiter(clock);
  const progress = new Map<string, AgentProgress>();
  const progressInflight = new Set<string>();
  function clearRoleProgressKeepSteps(jobId: string) {
    const prior = progress.get(jobId);
    if (prior?.steps?.length) progress.set(jobId, { turnFound: true, phase: prior.phase, waiting: false, steps: prior.steps });
    else progress.delete(jobId);
  }
  function observeRoleProgress(job: Job, workSignal: AbortSignal) {
    if (!statusCardsEnabled || !agent.progress || !job.after || !job.requestKey || progressInflight.has(job.id)) return;
    const readProgress = agent.progress;
    const requestKey = job.requestKey;
    progressInflight.add(job.id);
    void (async () => {
      try {
        const observed = await readProgress.call(agent, job.agentId, job.after!, requestKey, workSignal);
        if (signal.aborted || workSignal.aborted) return;
        const current = store.get().jobs.find(row => row.id === job.id);
        if (!current || current.reply !== null || current.stoppedAt || current.supersededBy || !working(current)) return;
        progress.set(job.id, core.openWaiting(observed, store.get().approvals, current.agentId)!);
        kickStatus(job.id);
      } catch {
        // Ignore progress errors without affecting reply polling.
      } finally {
        progressInflight.delete(job.id);
      }
    })();
  }
  const approvalBelongs = (approval: Approval) => {
    const job = store.get().jobs.find(row => row.id === approval.jobId);
    return !!job && allowed(job) && approval.appId === appId && approval.chatId === job.chatId &&
      approval.agentId === job.agentId && approval.ownerOpenId === job.ownerOpenId && approval.boundAt === job.boundAt;
  };
  const approvalCurrent = (approval: Approval) => {
    const job = store.get().jobs.find(row => row.id === approval.jobId);
    return !!job && job.reply === null && job.turnEnded === undefined && !job.stoppedAt && !job.supersededBy &&
      !stopIntents.has(job.id) && approvalBelongs(approval);
  };
  const approvalLane = createApprovalLane({
    store, clock, isActive: () => !signal.aborted, gate: limiter.gate(),
    channel: {
      sendCard: (chatId, card, uuid) => {
        const approval = store.get().approvals.find(row => "ap:" + row.id === uuid && row.chatId === chatId);
        const valid = () => {
          const current = store.get().approvals.find(row => row.id === approval?.id);
          return !!current && current.state === "sending" && approvalCurrent(current);
        };
        if (!valid()) return Promise.resolve({ kind: "rejected", code: "STOPPED" });
        const replyTo = approval ? threadDestinations.get(approval.jobId) : undefined;
        return source.sendCard(chatId, card, uuid, { beforePost: valid, ...(replyTo ? { replyTo } : {}) });
      },
      patchCard: async (messageId, card) => {
        const approval = store.get().approvals.find(row => row.messageId === messageId);
        if (!approval || !approvalBelongs(approval)) return { kind: "rejected", code: "STOPPED" };
        const result = await source.patchGuardedCard(messageId, card, () => {
          const current = store.get().approvals.find(row => row.id === approval.id && row.messageId === messageId);
          return !!current && approvalBelongs(current);
        });
        return result.kind === "dispatched" ? result.result : { kind: "rejected", code: "STOPPED" };
      },
    },
    port: {
      respondPermission: (agentId, requestId, reply, activeSignal) => {
        const approval = store.get().approvals.find(row => row.agentId === agentId && row.requestId === requestId);
        return approval && approval.state === "answering" && approvalCurrent(approval) ? agent.respondPermission(agentId, requestId, reply, activeSignal)
          : Promise.resolve({ kind: "gone" });
      },
      respondAutoAllow: (jobId, agentId, requestId, reply, activeSignal) => {
        const job = store.get().jobs.find(row => row.id === jobId);
        return job && working(job) && job.reply === null && job.turnEnded === undefined
          ? agent.respondPermission(agentId, requestId, reply, activeSignal)
          : Promise.resolve({ kind: "gone" });
      },
      checkPending: (agentId, requestId, activeSignal) => checkPendingOnPort(agent, agentId, requestId, activeSignal, target.cwd || null),
    },
    logic: {
      render: (approval, meta, q) => isRichQuestionApproval(approval) && (q?.questions || approval.choices.length > 0)
        ? renderQuestionCard({ approval, questions: q?.questions, answers: q?.answers, thread: q?.thread, texts: texts() })
        : core.renderApprovalCard(approval, texts(), meta),
      renderQuestion: (approval, q) => renderQuestionCardOutcome({ approval, questions: q.questions, answers: q.answers, thread: q.thread, texts: texts() }),
      markSent: core.markApprovalSent, markAnswering: core.markAnswering, applyRespond: core.applyRespond,
      reconcile: core.reconcileApprovals, staleText: () => texts().approvalStale,
      expiredText: () => texts().questionExpired, selectAtLeastOneText: () => texts().questionSelectAtLeastOne,
      tooLongText: () => texts().questionAnswerTooLong,
    },
    threadOf: jobId => threadDestinations.get(jobId),
    ownerOf: () => target.ownerOpenId,
    isJobCurrent: jobId => {
      const job = store.get().jobs.find(row => row.id === jobId);
      return !!job && working(job) && job.reply === null && job.turnEnded === undefined && nextJob()?.id === jobId;
    },
    taskUploads: jobId => groupMediaJobs.get(jobId)?.uploads,
    onDropped: approval => {
      void (async () => {
        const job = store.get().jobs.find(row => row.id === approval.jobId);
        if (!job || !approvalCurrent(approval) || !working(job)) return;
        await update(core.queueReply(job, texts().attention, now(), "error"));
        kickStatus(job.id);
        kick(true);
      })().catch(() => { if (!signal.aborted) logDiagnostic("INTERNAL", { operation: "role.approval.fallback" }); });
    },
  });
  const attachNote = (jobId: string, card: object) => {
    const count = groupMediaJobs.get(jobId)?.pendingCount;
    return count ? withGroupMediaNote(card, texts().mediaPendingAttached.replace("{{count}}", String(count))) : card;
  };
  const statusLane = createStatusLane({
    store,
    channel: {
      sendCard: (chatId, card, uuid, options) => {
        const job = store.get().jobs.find(row => core.statusCardUuid(row.id) === uuid && row.chatId === chatId);
        if (!job) return Promise.resolve({ kind: "rejected", code: "STOPPED" });
        const valid = () => allowed(job) && groupMediaMatches(job) && store.get().jobs.some(row => row.id === job.id &&
          row.appId === job.appId && row.requestKey === job.requestKey && row.boundAt === job.boundAt && row.ownerOpenId === job.ownerOpenId);
        if (!valid()) return Promise.resolve({ kind: "rejected", code: "STOPPED" });
        const replyTo = threadDestinations.get(job.id);
        return source.sendCard(chatId, attachNote(job.id, card), uuid, { ...options, beforePost: valid, ...(replyTo ? { replyTo } : {}) });
      },
      patchCard: async (messageId, card) => {
        const job = store.get().jobs.find(row => row.card?.messageId === messageId);
        if (!job || !allowed(job)) return { kind: "rejected", code: "STOPPED" };
        const outcome = await source.patchGuardedCard(messageId, attachNote(job.id, card), () => allowed(job) && groupMediaMatches(job));
        return outcome.kind === "dispatched" ? outcome.result : { kind: "rejected", code: "STOPPED" };
      },
      uploadImage: (bytes, name) => source.uploadImage(bytes, name),
    },
    clock, limiter,
    ...(cardBudget ? { cardBudget, appId, budgetNow: injectedClock ? () => Date.parse(clock.now()) : () => performance.now() } : {}),
    texts,
    questionFallbackOf: id => questionFallback.labels(id, texts()),
    progressOf: id => {
      // P022-B4: a waiting flag whose requests the plugin has since seen answered no longer shows.
      const observed = progress.get(id) ?? null;
      if (!observed?.waiting) return observed;
      const job = store.get().jobs.find(row => row.id === id);
      return job ? core.openWaiting(observed, store.get().approvals, job.agentId) : observed;
    },
    isActive: () => !signal.aborted,
    isStopped: job => !!job.stoppedAt,
    isStopInFlight: id => stopIntents.has(id) || cardStopInFlight.has(id),
    onCardCreated: (id, mid) => { liveStopCards.set(id, mid); },
    onCardClosed: id => { liveStopCards.delete(id); progress.delete(id); },
    onCreateFailed: job => {
      const current = store.get().jobs.find(row => row.id === job.id);
      if (!current || current.reply !== null || current.turnEnded !== undefined || !mediaCurrent(current)) return;
      notices.notify(current.chatId, texts().mediaQueued, "media:" + current.id,
        () => {
          const fresh = store.get().jobs.find(row => row.id === current.id);
          return !!fresh && fresh.reply === null && fresh.turnEnded === undefined && mediaCurrent(fresh);
        });
    },
  });
  const kickStatus = (id: string) => { if (statusCardsEnabled) statusLane.kick(id); };
  const kickQueueStatus = (id: string) => {
    kickStatus(id);
    for (const job of resumableRoleJobs()) if (job.dispatch === "pending" && job.id !== id) kickStatus(job.id);
  };
  const resumableRoleJobs = () => core.resumable(store.get()).filter(job => job.requestKey && !job.legacyResult && !job.stoppedAt);
  const nextJob = () => {
    if (!canDispatch()) return undefined;
    const jobs = resumableRoleJobs();
    const runnable = stopIntents.size ? jobs.filter(job => !stopIntents.has(job.id) &&
      !hasStopInGeneration(job.chatId, job.boundAt)) : jobs;
    const next = runnable.find(job => job.interruptOf) ?? runnable[0];
    return queueStops.has(target.agentId) && queueStops.get(target.agentId) !== next?.id ? undefined : next;
  };
  function retireJobApprovals(draft: PluginState, job: Job, changed: string[]) {
    approvalLane.clearJob(job.id);
    draft.approvals = draft.approvals.map(approval => {
      if (approval.jobId !== job.id) return approval;
      const next = core.reconcileApprovals([approval], job.agentId, [])[0];
      if (next.state !== approval.state) changed.push(approval.id);
      return next;
    });
  }
  const update = async (job: Job) => {
    const changed: string[] = [];
    await store.update(draft => {
    if (signal.aborted || !canDispatch()) return;
    const index = draft.jobs.findIndex(entry => entry.id === job.id);
    if (index >= 0 && !draft.jobs[index].stoppedAt && !draft.jobs[index].supersededBy && !stopIntents.has(job.id)) {
      const current = draft.jobs[index];
      const next = { ...job, card: current.card };
      if (next.dispatch === "sent" && next.interruptOf) {
        const previousIndex = draft.jobs.findIndex(row => row.id === next.interruptOf);
        const previous = previousIndex >= 0 ? draft.jobs[previousIndex] : undefined;
        const settled = settleInterrupt(previous && !previous.stoppedAt ? previous : undefined, next, now());
        draft.jobs[index] = settled.next;
        if (previousIndex >= 0 && settled.previous) {
          draft.jobs[previousIndex] = settled.previous;
          if (settled.previous.supersededBy?.id === next.id) {
            clearJobDispatchAttempts(settled.previous.id);
            retireJobApprovals(draft, settled.previous, changed);
          }
        }
      } else draft.jobs[index] = next;
    }
    });
    if (job.reply !== null || job.stoppedAt !== undefined || job.supersededBy !== undefined || job.dispatch === "failed") {
      approvalLane.clearJob(job.id);
    }
    for (const id of changed) approvalLane.kick(id);
  };

  async function callRoleAgentDispatch<T>(
    job: Job, stage: DispatchStage, fn: () => Promise<T>,
  ): Promise<{ ok: true; value: T } | { ok: false; delay: number }> {
    try { return { ok: true, value: await fn() }; }
    catch (error) {
      if (signal.aborted) throw error;
      if (isConnectionError(error) || error instanceof UserFacingError) throw error;
      const latest = store.get().jobs.find(row => row.id === job.id);
      if (!latest || !working(latest)) { clearJobDispatchAttempts(job.id); return { ok: false, delay: 0 }; }
      onDispatchCode?.("AGENT_UNAVAILABLE");
      const outcome = recordDispatchFailure(dispatchAttempts, sendingBackoffAttempts, latest, stage, error);
      if (outcome.kind === "exhausted") {
        clearJobDispatchAttempts(job.id);
        await update(core.queueReply(core.markDispatchFailed(clearInterrupt(latest)), texts().dispatchAgentUnavailable, now(), "error"));
        return { ok: false, delay: 0 };
      }
      lastStepDispatchBackoff = true;
      return { ok: false, delay: outcome.delay };
    }
  }

  async function step(job: Job, workSignal: AbortSignal): Promise<number> {
    if (uncommittedMedia) await settleSavedMedia();
    // A cutover revokes dispatch without invalidating the job. Leave it
    // available to the handoff ledger after the worker and socket stop.
    if (paused || signal.aborted || !canDispatch()) return 0;
    const groupMedia = groupMediaJobs.get(job.id);
    if (!allowed(job) || !groupMediaMatches(job, groupMedia)) {
      clearJobDispatchAttempts(job.id);
      const legacyResult = job.dispatch === "sent" ? "accepted" : job.sendStartedAt ? "uncertain" : undefined;
      await update(legacyResult ? { ...job, legacyResult } : { ...job, dispatch: "failed" });
      return 0;
    }
    activeChatId = job.chatId;
    const time = now();
    let mediaReceiptChecked = false;
    if ((job.media || groupMedia) && job.dispatch === "sending" && job.sendStartedAt && job.after && job.requestKey) {
      const subResult = await callRoleAgentDispatch(job, "submitted", () => agent.submitted(job.agentId, job.after!, job.requestKey!, workSignal));
      if (!subResult.ok) return subResult.delay;
      const receipt = subResult.value;
      if (!working(job)) return 0;
      if (receipt === "found") {
        clearJobDispatchAttempts(job.id); onDispatchCode?.(null);
        await update(core.markSent(job)); return 0;
      }
      if (!job.interruptOf) {
        clearJobDispatchAttempts(job.id);
        await update(core.queueReply(core.markDispatchFailed(job), texts().mediaInboundUncertain, now(), "error"));
        return 0;
      }
      if (receipt === "unknown") return 1000;
      mediaReceiptChecked = true;
    }
    if (groupMedia && (job.dispatch === "pending" || job.dispatch === "sending")) {
      const fail = async (text: string) => {
        clearJobDispatchAttempts(job.id);
        mediaAttempts.delete(job.id);
        await update(core.queueReply(core.markDispatchFailed(job), text, now(), "error"));
        return 0;
      };
      const current = () => working(job) && groupMediaMatches(job, groupMedia);
      if (!current() || !uploadFile) return fail(texts().mediaRejected);
      const resource = groupMedia.resources[groupMedia.uploads.length];
      if (resource) {
        const requestId = "fb-media:" + hash([job.requestKey!, resource.messageId, resource.media.fileKey]);
        const result = await uploadGroupInbound(resource.media, resource.messageId, requestId, source,
          { uploadFile }, clock, workSignal, current);
        if (result.kind === "cancelled") return 0;
        if (result.kind === "retry") {
          const count = (mediaAttempts.get(job.id) ?? 0) + 1;
          mediaAttempts.set(job.id, count);
          return count >= MEDIA_MAX_ATTEMPTS ? fail(texts().mediaRejected) : (result.retryAfterMs ?? 2000);
        }
        if (result.kind === "rejected") return fail(result.reason === "too_large" ? texts().mediaTooLarge :
          result.reason === "invalid_type" || result.reason === "empty" ? texts().mediaInvalidType : texts().mediaRejected);
        mediaAttempts.delete(job.id);
        groupMedia.uploads.push(result.file);
        return 0;
      }
    }
    if (job.media && (job.dispatch === "pending" || job.dispatch === "sending")) {
      const media = job.media;
      const fail = async (text: string) => {
        clearJobDispatchAttempts(job.id);
        await update(core.queueReply(core.markDispatchFailed(job), text, now(), "error")); return 0;
      };
      if (!mediaCurrent(job)) return fail(texts().mediaRejected);
      if (mediaExpired(media, time)) return fail(texts().mediaExpired);
      if (media.stage === "queued") {
        const acquired = await acquireInbound(media, job.id, source, mediaFiles, clock, workSignal, () => mediaCurrent(job), async saved => {
          uncommittedMedia = { jobId: job.id, path: saved.path };
          try {
            if (mediaCurrent(job)) await update({ ...job, media: { ...media, stage: "saved", path: saved.path,
              savedAt: saved.savedAt, mimeType: saved.mimeType, fileName: saved.fileName } });
          } finally {
            await settleSavedMedia();
          }
        });
        if (acquired.kind === "cancelled") return 0;
        if (acquired.kind === "retry") {
          const count = (mediaAttempts.get(job.id) ?? 0) + 1; mediaAttempts.set(job.id, count);
          return count >= MEDIA_MAX_ATTEMPTS ? fail(texts().mediaRejected) : (acquired.retryAfterMs ?? 2000);
        }
        if (acquired.kind === "rejected") return fail(acquired.reason === "too_large" ? texts().mediaTooLarge :
          acquired.reason === "invalid_type" || acquired.reason === "empty" ? texts().mediaInvalidType :
          acquired.reason === "save_failed" ? texts().mediaSaveFailed : texts().mediaRejected);
        return 0;
      }
      if (media.stage === "saved") {
        if (!uploadFile) return fail(texts().mediaRejected);
        const uploaded = await uploadInbound(media, job.id, { uploadFile: input => uploadFile({ ...input, requestId: job.requestKey }) }, mediaFiles, clock, workSignal, () => mediaCurrent(job));
        if (uploaded.kind === "cancelled") return 0;
        if (uploaded.kind === "retry") {
          const count = (mediaAttempts.get(job.id) ?? 0) + 1; mediaAttempts.set(job.id, count);
          return count >= MEDIA_MAX_ATTEMPTS ? fail(texts().mediaRejected) : 2000;
        }
        if (uploaded.kind === "expired") return fail(texts().mediaExpired);
        if (uploaded.kind === "rejected") return fail(texts().mediaRejected);
        await update({ ...job, media: { ...media, stage: "uploaded", upload: uploaded.file } });
        return 0;
      }
    }
    if (job.reply) {
      const delay = Date.parse(job.reply.nextAt) - Date.parse(time);
      if (delay > 0) return delay;
      const index = job.reply.cardsSent;
      const canSendFile = () => {
        const data = store.get();
        const binding = isRoleGroupChat(data, job.chatId)
          ? data.bindings.find(row => row.chatId === job.chatId && row.agentId === target.agentId && row.ownerOpenId === target.ownerOpenId)
          : { chatId: job.chatId, agentId: target.agentId, ownerOpenId: target.ownerOpenId, boundAt: target.boundAt };
        return canSendReplyFile(mediaCapabilities, binding, appId);
      };
      const closed = closedSessionCard?.(job);
      const { totalCards, result, settled: preSettled } = closed ? {
        totalCards: 1, settled: undefined,
        result: await source.sendCard(job.chatId, closed, core.cardUuid(job.id, 0), {
          guard: "reply", beforePost: () => working(job), replyTo: threadDestinations.get(job.id),
        }),
      } : await sendReplyWithLongFileSupport({
        channel: source,
        job,
        texts: texts(),
        now,
        signal,
        beforePost: () => working(job),
        replyTo: () => threadDestinations.get(job.id),
        canSendFile,
        persist: async next => { if (ownsRunnableJob(job)) await update(next); },
      });
      const settled = preSettled ?? core.applyCardResult(job, index, totalCards, result, now());
      // Quiescing waits for the worker so a posted reply can record its receipt.
      if (!preSettled && ownsRunnableJob(job)) await update(settled);
      replyFollowUps.onReplySettled({
        previousState: job.reply.state,
        settled,
        latest: store.get().jobs.find(row => row.id === job.id),
        result,
        channel: source,
        appId,
        contents: () => replyFollowUpTexts(texts()),
        signal,
        canPush: latest => !paused && ownsRunnableJob(latest),
        stillCurrent: latest => !signal.aborted && !paused && ownsRunnableJob(latest),
      });
      return 0;
    }
    if (job.dispatch === "pending") {
      const snapResult = await callRoleAgentDispatch(job, "snapshot", () => agent.snapshot(job.agentId, workSignal));
      if (!snapResult.ok) return snapResult.delay;
      const snapshot = snapResult.value;
      if (!allowed(job)) { clearJobDispatchAttempts(job.id); return 0; }
      if (!snapshot || snapshot.archived) {
        clearJobDispatchAttempts(job.id); onDispatchCode?.(null);
        await update(core.queueReply(core.markDispatchFailed(job), en.gone, time, "error"));
        return 0;
      }
      if (snapshot.busy && !job.interruptOf) {
        dispatchAttempts.delete(job.id); onDispatchCode?.(null);
        return 1000;
      }
      if (job.interruptOf && !snapshot.busy) {
        const previous = store.get().jobs.find(row => row.id === job.interruptOf);
        if (previous && previous.reply === null && !previous.stoppedAt && !previous.supersededBy) {
          clearJobDispatchAttempts(job.id); onDispatchCode?.(null);
          await update({ ...clearInterrupt(job), dispatch: "pending", after: null, sendStartedAt: undefined });
          return 0;
        }
      }
      const tailResult = await callRoleAgentDispatch(job, "tail", () => agent.tail(job.agentId, workSignal));
      if (!tailResult.ok) return tailResult.delay;
      if (allowed(job)) {
        dispatchAttempts.delete(job.id); onDispatchCode?.(null);
        await update(core.markSending(job, tailResult.value));
      }
      return 0;
    }
    const key = job.requestKey!;
    const cursor = job.after;
    if (!cursor) throw new UserFacingError("STORE_CORRUPT");
    if (job.dispatch === "sending") {
      if (job.sendStartedAt && !mediaReceiptChecked) {
        const subResult = await callRoleAgentDispatch(job, "submitted", () => agent.submitted(job.agentId, cursor, key, workSignal));
        if (!subResult.ok) return subResult.delay;
        const receipt = subResult.value;
        if (receipt === "found") {
          clearJobDispatchAttempts(job.id); onDispatchCode?.(null);
          await update(core.markSent(job));
          return 0;
        }
        if (receipt === "unknown") return 1000;
      }
      if (job.interruptOf && (job.interruptAttempts ?? 0) >= MAX_INTERRUPT_ATTEMPTS) {
        clearJobDispatchAttempts(job.id);
        await update(core.queueReply(core.markDispatchFailed(clearInterrupt(job)), texts().interruptSubmitFailed, now(), "error"));
        return 0;
      }
      if (job.interruptOf) {
        const previous = store.get().jobs.find(row => row.id === job.interruptOf);
        if (!previous || !working(previous) || previous.reply !== null || previous.turnEnded !== undefined) {
          clearJobDispatchAttempts(job.id);
          await update({ ...clearInterrupt(job), dispatch: "pending", after: null, sendStartedAt: undefined });
          return 0;
        }
        if (!previous.after || !previous.requestKey || !agent.stopSnapshot || !agent.turnOf) return 1000;
        const turnResult = await callRoleAgentDispatch(job, "turnOf", () => agent.turnOf!(previous.agentId, previous.after!, previous.requestKey!, workSignal));
        if (!turnResult.ok) return turnResult.delay;
        const turn = turnResult.value;
        const liveResult = await callRoleAgentDispatch(job, "stopSnapshot", () => agent.stopSnapshot!(previous.agentId, workSignal));
        if (!liveResult.ok) return liveResult.delay;
        const live = liveResult.value;
        if (!working(previous) || !working(job) || !turn || !live?.busy || live.activeTurnId !== turn) return 1000;
      }
      const prepared = { ...job, sendStartedAt: time,
        ...(job.interruptOf ? { interruptRequested: true, interruptAttempts: (job.interruptAttempts ?? 0) + 1 } : {}) };
      await update(prepared);
      if (!working(job)) return 0;
      if (job.interruptOf) {
        const predecessor = store.get().jobs.find(row => row.id === job.interruptOf);
        if (!predecessor || !working(predecessor) || predecessor.reply !== null || predecessor.turnEnded !== undefined) return 0;
      }
      if (job.media && !mediaCurrent(job)) return 0;
      if (!groupMediaMatches(job, groupMedia)) return 0;
      const sendResult = await callRoleAgentDispatch(job, "send", () => agent.send(job.agentId, en.inbound + "\n" + job.text, key, workSignal,
        groupMedia?.uploads ?? (job.media?.stage === "uploaded" && job.media.upload ? [job.media.upload] : undefined),
        job.interruptOf ? "interrupt" : "queue"));
      if (!sendResult.ok) return sendResult.delay;
      if (sendResult.value === "accepted") {
        clearJobDispatchAttempts(job.id); onDispatchCode?.(null);
        await update(core.markSent(prepared));
        if (!workSignal.aborted) questionFallback.track(job.id);
      }
      return sendResult.value === "accepted" ? 0 : 1000;
    }
    if (await questionFallback.probe(agent, job, key, workSignal, texts,
      isRoleGroupChat(store.get(), job.chatId), update, () => {
        const current = store.get().jobs.find(row => row.id === job.id);
        return !!current && current.reply === null && working(current) &&
          !queueStops.has(job.agentId) && !cardStopInFlight.has(job.id);
      })) return 0;
    if (workSignal.aborted) return 0;
    if (queueStops.has(job.agentId) && questionFallback.hasClaim(job.id)) return 1000;
    const poll = new AbortController();
    replyPoll = poll;
    let result: Awaited<ReturnType<RoleAgent["finalReply"]>>;
    try { result = await agent.finalReply(job.agentId, cursor, key, 1000, AbortSignal.any([workSignal, poll.signal])); }
    catch (error) { if (poll.signal.aborted) return 0; throw error; }
    finally { if (replyPoll === poll) replyPoll = undefined; }
    if (poll.signal.aborted) return 0;
    if (!working(job)) { clearJobDispatchAttempts(job.id); return 0; }
    if (result.kind === "pending") {
      if (store.get().approvals.some(row => row.agentId === job.agentId && ACTIVE_APPROVAL_STATES.has(row.state))) {
        const requests = await agent.permissions(job.agentId, workSignal);
        if (allowed(job)) {
          await approvalLane.reconcile(job.agentId, requests.map(request => request.requestId));
          if (!requests.length) { clearRoleProgressKeepSteps(job.id); kickStatus(job.id); }
        }
      }
      observeRoleProgress(job, workSignal);
      return questionFallback.delay(job.id, 1000);
    }
    if (result.kind === "attention" && result.reason === "permission") {
      const priorSteps = progress.get(job.id)?.steps;
      progress.set(job.id, { turnFound: true, phase: "thinking", waiting: true, ...(priorSteps ? { steps: priorSteps } : {}) });
      kickStatus(job.id);
      // P022-B4: the finish status was read before this list. Keep waiting for every listed request,
      // count unreadable entries as still waiting, and without a count leave the flag as read.
      const read = agent.permissionsRead ? await agent.permissionsRead(job.agentId, workSignal) : null;
      const requests = read ? read.requests : await agent.permissions(job.agentId, workSignal);
      if (!allowed(job)) return 0;
      const roleAgentInfo = await agent.agentInfo?.(job.agentId, workSignal).catch(() => null) ?? null;
      const botCwd = target.cwd || roleAgentInfo?.cwd || null;
      const isLocal = roleAgentInfo?.isLocal;
      const { remaining } = await approvalLane.filterAutoAllow(job, requests, botCwd, { isLocal });
      if (!allowed(job)) return 0;
      const pathChecks = new Map(await Promise.all(remaining.map(async r => [r.requestId, await verifyApprovalPath(r, botCwd, { isLocal })] as const)));
      if (!allowed(job)) return 0;
      if (read && progress.get(job.id)?.waiting) {
        const latestSteps = progress.get(job.id)?.steps;
        const listed: AgentProgress = { turnFound: true, phase: "thinking", waiting: true,
          pendingIds: [...remaining.map(request => request.requestId), ...Array<string>(read.unreadable).fill("")],
          ...(latestSteps ? { steps: latestSteps } : {}) };
        progress.set(job.id, listed);
        // Nothing left, or only requests already answered here: refresh the card now.
        if (!core.openWaiting(listed, store.get().approvals, job.agentId)!.waiting) kickStatus(job.id);
      }
      const created: string[] = [];
      const metas: Array<[string, core.ApprovalViewMeta]> = [];
      const qDefs: Array<[string, PermissionRequest["questions"]]> = [];
      let fallback = false;
      const pendingIds = new Set(remaining.map(request => request.requestId));
      await store.update(draft => {
        if (!allowed(job)) return;
        if (draft.approvals.some(row => row.jobId === job.id && row.state === "dropped" && pendingIds.has(row.requestId))) {
          fallback = true;
          return;
        }
        for (const request of remaining) {
          const existing = draft.approvals.find(row => row.agentId === job.agentId && row.requestId === request.requestId);
          if (existing) {
            if (!approvalLane.metaOf(existing.id)) metas.push([existing.id, core.approvalViewMeta(request, botCwd, pathChecks.get(request.requestId))]);
            if (!approvalLane.questionsOf(existing.id) && usesQuestionCardRequest(request)) qDefs.push([existing.id, request.questions]);
            continue;
          }
          if (draft.approvals.length >= 200) {
            const evict = oldestTerminalApprovalIndex(draft.approvals, job.agentId, pendingIds);
            if (evict < 0) { fallback = true; break; }
            draft.approvals.splice(evict, 1);
          }
          const pathCheck = pathChecks.get(request.requestId);
          const approval = core.newApproval(job, request, texts(), now(), () => randomUUID().replaceAll("-", ""), { cwd: botCwd, pathCheck });
          approval.appId = appId; approval.boundAt = job.boundAt; approval.ownerOpenId = job.ownerOpenId;
          draft.approvals.push(approval); created.push(approval.id);
          metas.push([approval.id, core.approvalViewMeta(request, botCwd, pathCheck)]);
          if (usesQuestionCardRequest(request)) qDefs.push([approval.id, request.questions]);
        }
      });
      for (const [id, meta] of metas) approvalLane.rememberMeta(id, meta);
      for (const [id, qs] of qDefs) approvalLane.rememberQuestions(id, qs);
      if (fallback) { clearJobDispatchAttempts(job.id); onDispatchCode?.(null); await update(core.queueReply(job, texts().attention, now(), "error")); return 0; }
      await approvalLane.reconcile(job.agentId, remaining.map(request => request.requestId));
      for (const id of created) approvalLane.kick(id);
      return 1000;
    }
    clearRoleProgressKeepSteps(job.id);
    await approvalLane.reconcile(job.agentId, []);
    if (!working(job)) { clearJobDispatchAttempts(job.id); return 0; }
    clearJobDispatchAttempts(job.id); onDispatchCode?.(null);
    const text = result.kind === "reply" ? core.stripLeadingDivider(result.text) : "";
    const outcome = result.kind === "reply" ? "reply" : result.reason === "interrupted" ? "interrupted" : "error";
    const fallback = outcome === "reply" ? texts().empty : outcome === "interrupted" ? texts().interrupted :
      result.kind === "attention" && result.reason === "unmatched" ? texts().unmatched : texts().attention;
    await update(core.queueReply({ ...job, turnEnded: outcome === "reply" ? "completed" : "failed" },
      isBlank(text) ? fallback : text, now(), outcome));
    return 0;
  }

  async function run(workSignal: AbortSignal) {
    while (!workSignal.aborted && !paused && !dispatchHeld) {
      let job = nextJob();
      if (!job) return;
      let retry = 0;
      lastStepDispatchBackoff = false;
      try {
        retry = await step(job, workSignal);
        kickQueueStatus(job.id);
        if (job.interruptOf) kickStatus(job.interruptOf);
      }
      catch (error) {
        if (signal.aborted || workSignal.aborted) return;
        const code = error instanceof UserFacingError ? error.code : isConnectionError(error) ? "PASEO_UNAVAILABLE" : "INTERNAL";
        logDiagnostic(code, { operation: "role.job" });
        retry = 2000;
      }
      if (retry && !workSignal.aborted) {
        const pause = retryWait = new AbortController();
        dispatchBackingOffJobId = lastStepDispatchBackoff ? job.id : undefined;
        try { await wait(retry, AbortSignal.any([workSignal, pause.signal]), clock); }
        catch (error) { if (!workSignal.aborted && !pause.signal.aborted) throw error; }
        finally {
          if (retryWait === pause) retryWait = undefined;
          dispatchBackingOffJobId = undefined;
        }
      }
    }
  }

  function kick(force = false) {
    if (signal.aborted || paused || dispatchHeld) return;
    if (worker) {
      if (force || !dispatchBackingOffJobId || nextJob()?.id !== dispatchBackingOffJobId) retryWait?.abort();
      return;
    }
    workerAbort = new AbortController();
    worker = run(AbortSignal.any([signal, workerAbort.signal])).finally(() => {
      worker = undefined;
      workerAbort = undefined;
      if (!signal.aborted && !paused && !dispatchHeld && nextJob()) kick(true);
    });
  }

  const deniedMediaNotices = new Set<string>();
  function notifyDeniedMedia(message: NormalizedMessage) {
    if (deniedMediaNotices.has(message.messageId)) return;
    deniedMediaNotices.add(message.messageId);
    if (deniedMediaNotices.size > 500) deniedMediaNotices.delete(deniedMediaNotices.values().next().value!);
    logDiagnostic("G_NOT_AUTHORIZED", { operation: "role.media.receive" });
    notices.mediaDenied(message.chatId, "media-denied:" + message.messageId,
      () => !signal.aborted && authorized(store.get()));
  }

  async function admit(mutate: Parameters<StateStore["update"]>[0]) {
    for (;;) {
      await waitForAdmission();
      let retry = false;
      const result = await store.update(draft => {
        if (paused) { retry = true; return; }
        signal.throwIfAborted();
        mutate(draft);
      });
      if (!retry) return result;
    }
  }

  const roleGroupStatus = createGroupStatus<{ chatId: string; agentId: string; current: (data: PluginState) => boolean }>({
    now: () => Date.parse(now()), clock, texts,
    active: () => !signal.aborted && !paused,
    connection: () => {
      const connected = hostConnected?.();
      return connected === undefined ? "unknown" : connected ? "connected" : "disconnected";
    },
    state: () => {
      const data = store.get();
      return { ...data, jobs: data.jobs.filter(ownsJob), approvals: data.approvals.filter(approvalBelongs) };
    },
    refresh: agentId => agent.snapshot(agentId, signal),
    verify: scope => scope.current(store.get()),
  });

  async function receive(message: NormalizedMessage) {
    if (!canDispatch()) return;
    const group = message.chatType === "group";
    const botOpenId = source.botOpenId();
    const inline = group ? (message.media ? [message.media] : message.postImages ?? []) : [];
    const initialGroupAccess = group ? groupMediaAccess(store.get(), message.chatId) : null;
    const initialGroupScope = initialGroupAccess?.scope ?? null;
    const threadScope = (scope: string) => JSON.stringify([scope, message.threadId ?? message.rootId ?? null]);
    const mentioned = botOpenId !== null && message.mentions.some(mention => mention.openId === botOpenId);
    if (inline.length) {
      if (message.senderType !== "user" || message.senderOpenId !== target.ownerOpenId) return;
      if (!mentioned) {
        if (initialGroupScope === null) {
          if (message.media && initialGroupAccess?.explicitlyDenied) notifyDeniedMedia(message);
          return;
        }
        await waitForAdmission();
        if (groupMediaScope(store.get(), message.chatId) === initialGroupScope) {
          pendingGroupMedia.remember(message.messageId, message.createdAt, threadScope(initialGroupScope), inline);
        }
        return;
      }
    } else if (message.media) {
      if (message.senderType !== "user" || message.senderOpenId !== target.ownerOpenId) return;
      const current = store.get();
      if (!authorized(current)) return;
      if (!isRoleGroupChat(current, message.chatId)) onOwnerPrivateChat?.(message.chatId);
      const dmBinding: Binding = { chatId: message.chatId, agentId: target.agentId, ownerOpenId: target.ownerOpenId, boundAt: target.boundAt };
      if (!mediaCapabilities.approve(dmBinding, appId, "receive_media")) {
        notifyDeniedMedia(message);
        return;
      }
    } else if (message.chatType === "p2p" && message.senderType === "user" &&
        message.senderOpenId === target.ownerOpenId && authorized(store.get()) &&
        !isRoleGroupChat(store.get(), message.chatId)) {
      onOwnerPrivateChat?.(message.chatId);
    }
    const text = message.media
      ? "media"
      : roleText(message, target.ownerOpenId, botOpenId) ?? (inline.length ? "media" : null);
    if (text === null) return;
    if (!inline.length && isGroupStatusCommand(text)) {
      if (message.chatType !== "group") return;
      const initial = store.get();
      const boundAt = bindingGeneration(initial, message.chatId);
      if (boundAt === null || !authorized(initial)) return;
      const verifiedAt = initial.verifiedFeishuIdentity?.verifiedAt;
      const current = (data: PluginState) => !signal.aborted && !paused && authorized(data) &&
        data.verifiedFeishuIdentity?.verifiedAt === verifiedAt && bindingGeneration(data, message.chatId) === boundAt;
      let accepted = false;
      await admit(draft => {
        if (!current(draft) || hasGroupStatusReply(draft.groupStatusReplies ?? [], appId, message.messageId, now()) ||
            !roleGroupStatus.allow(message.chatId)) return;
        draft.groupStatusReplies = rememberGroupStatusReply(draft.groupStatusReplies ?? [], { appId, messageId: message.messageId }, now());
        accepted = true;
      });
      if (!accepted || !current(store.get())) return;
      const replyTo = {
        chatId: message.chatId, replyToMessageId: message.messageId, replyInThread: true as const,
        threadId: message.threadId, rootId: message.rootId,
      };
      void roleGroupStatus.run({
        scope: { chatId: message.chatId, agentId: target.agentId, current },
        messageId: message.messageId,
        send: (summary, key) => source.sendCard(message.chatId, core.renderReply(summary)[0], core.cardUuid(key, 0), {
          beforePost: () => current(store.get()), replyTo,
        }),
      });
      return;
    }
    if (message.chatType === "group" && !inline.length && isRoleAcknowledgement(text) &&
        !store.get().approvals.some(approval => approval.chatId === message.chatId && approval.kind === "question" &&
          ACTIVE_APPROVAL_STATES.has(approval.state) && approvalCurrent(approval))) return;
    if (!inline.length && isStopCommand(text)) {
      await stop(message);
      return;
    }
    if (!inline.length && !message.media && await tryAnswerOpenQuestion({
      lane: approvalLane, message, text, botOpenId, hasInlineMedia: inline.length > 0, isCurrent: approvalCurrent,
      commitSeen: async () => {
        let ok = false;
        await admit(draft => {
          if (signal.aborted || !authorized(draft) || core.isSeen(draft.seen, message.messageId)) return;
          draft.seen = core.remember(draft.seen, message.messageId);
          ok = true;
        });
        return ok;
      },
      onTooLong: () => {
        const replyTo = message.chatType === "group" ? {
          chatId: message.chatId, replyToMessageId: message.messageId, replyInThread: true as const,
          ...(message.threadId ? { threadId: message.threadId } : {}),
          ...(message.rootId ? { rootId: message.rootId } : {}),
        } : undefined;
        void source.sendCard(
          message.chatId,
          core.renderReply(texts().questionAnswerTooLong)[0],
          core.cardUuid("q-long:" + message.messageId, 0),
          replyTo ? { replyTo } : undefined,
        ).catch(() => {});
      },
    })) return;
    if (!inline.length && message.chatType === "group" && extensions) {
      const current = store.get();
      const binding = current.bindings.find(row => row.chatId === message.chatId && row.agentId === target.agentId && row.ownerOpenId === target.ownerOpenId);
      const matched = binding && authorized(current) && extensions.matchCommand({ text, appId, binding });
      if (matched) {
        if (core.isSeen(current.seen, message.messageId)) return;
        await waitForAdmission();
        let accepted: GCardCommandMatch | undefined;
        const stillAuthorized = () => {
          const data = store.get();
          return !signal.aborted && !paused && authorized(data) && data.bindings.some(row =>
            row.chatId === matched.binding.chatId && row.agentId === matched.binding.agentId &&
            row.ownerOpenId === matched.binding.ownerOpenId && row.boundAt === matched.binding.boundAt);
        };
        await store.update(draft => {
          if (!stillAuthorized() || core.isSeen(draft.seen, message.messageId)) return;
          const fresh = draft.bindings.find(row => row.chatId === matched.binding.chatId && row.agentId === matched.binding.agentId &&
            row.ownerOpenId === matched.binding.ownerOpenId && row.boundAt === matched.binding.boundAt);
          accepted = fresh ? extensions.matchCommand({ text, appId, binding: fresh }) ?? undefined : undefined;
          if (accepted) draft.seen = core.remember(draft.seen, message.messageId);
        }, () => { if (!stillAuthorized()) throw new UserFacingError("STOPPED"); });
        if (accepted) await extensions.openCommand(accepted, signal);
        return;
      }
    }
    let deniedInTx = false;
    let queueFull = false;
    let createdPrivateJobId: string | undefined;
    let createdGroupJobId: string | undefined;
    let evictedJobId: string | undefined;
    let matchedPending: ReturnType<typeof pendingGroupMedia.matching> = [];
    let stagedMedia: GroupMediaBatch | undefined;
    const admitJob = () => admit(draft => {
      deniedInTx = false;
      createdPrivateJobId = undefined;
      createdGroupJobId = undefined;
      evictedJobId = undefined;
      if (signal.aborted || !authorized(draft) || core.isSeen(draft.seen, message.messageId) ||
          draft.jobs.some(job => job.id === message.messageId)) return;
      const binding = !group && !isRoleGroupChat(draft, message.chatId) && message.senderType === "user" &&
          message.senderOpenId === target.ownerOpenId
        ? { chatId: message.chatId, agentId: target.agentId, ownerOpenId: target.ownerOpenId, boundAt: target.boundAt }
        : undefined;
      if (!group && message.media && (!binding || !mediaCapabilities.approve(binding, appId, "receive_media"))) {
        if (binding) deniedInTx = true;
        return;
      }
      const priorScope = group ? groupMediaScope(draft, message.chatId) : null;
      if (inline.length && priorScope !== initialGroupScope) return;
      if (inline.length && priorScope === null && isRoleGroupChat(draft, message.chatId)) {
        deniedInTx = true;
        return;
      }
      if (group) {
        const sessions = draft.roleSessions ??= [];
        if (!sessions.some(entry => entry.chatId === message.chatId)) {
          sessions.push({ chatId: message.chatId, generation: randomUUID(), active: true });
        }
      }
      const boundAt = bindingGeneration(draft, message.chatId);
      if (boundAt === null) return;
      const scope = group ? groupMediaScope(draft, message.chatId) : null;
      if (inline.length && scope === null) { deniedInTx = true; return; }
      if (chatQueueFull(agentQueue(draft.jobs, target.agentId), message.chatId)) {
        draft.seen = core.remember(draft.seen, message.messageId);
        queueFull = true;
        return;
      }
      if (draft.jobs.length === 200) {
        const evict = draft.jobs.findIndex(job => !job.legacyResult && (job.reply?.state === "sent" ||
          (job.reply?.state === "failed" && job.reply.code !== "SEND_UNCERTAIN") || (job.dispatch === "failed" && !job.reply && (!job.stoppedAt || !job.card?.messageId || job.card.closed))));
        if (evict < 0) throw new UserFacingError("INTERNAL");
        const [removed] = draft.jobs.splice(evict, 1);
        evictedJobId = removed.id;
      }
      draft.seen = core.remember(draft.seen, message.messageId);
      draft.jobs.push({
        ...core.createJob({ ...message, text }, target.agentId, now()),
        appId, ownerOpenId: target.ownerOpenId, boundAt, requestKey: "fb-role:" + hash([appId, message.messageId]),
        ...(message.media && binding ? { media: newInboundMedia(message.media, appId, binding) } : {}),
      });
      if (scope !== null) {
        matchedPending = priorScope !== null && priorScope === initialGroupScope ? pendingGroupMedia.matching(threadScope(priorScope)) : [];
        const root = message.rootId ?? message.threadId;
        if (root && priorScope !== null && priorScope === initialGroupScope) {
          const mainScope = JSON.stringify([priorScope, null]);
          const rootedFile = pendingGroupMedia.matching(mainScope).filter(entry => entry.resources.some(resource => resource.messageId === root));
          matchedPending.push(...rootedFile);
        }
        const pending = matchedPending.flatMap(entry => entry.resources);
        const resources = [...pending, ...inline.map(media => ({ messageId: message.messageId, media }))];
        if (resources.length) {
          stagedMedia = { scope, pendingCount: pending.length, resources, uploads: [] };
          groupMediaJobs.set(message.messageId, stagedMedia);
        }
      }
      if (message.chatType === "p2p") createdPrivateJobId = message.messageId;
      else if (message.chatType === "group") createdGroupJobId = message.messageId;
    });
    if (group) {
      await groupAdmission.run(async () => {
        try {
          await admitJob();
          pendingGroupMedia.consume(matchedPending);
        } catch (error) {
          if (stagedMedia) groupMediaJobs.delete(message.messageId);
          throw error;
        }
      });
    } else {
      await admitJob();
    }
    if (evictedJobId) {
      replyFollowUps.forget(evictedJobId);
      threadDestinations.forget(evictedJobId);
      groupMediaJobs.delete(evictedJobId);
    }
    if (!signal.aborted) {
      if (createdPrivateJobId) replyFollowUps.rememberPrivate(createdPrivateJobId);
      if (createdGroupJobId) threadDestinations.remember(createdGroupJobId, message);
    }
    if (deniedInTx) {
      notifyDeniedMedia(message);
      return;
    }
    if (queueFull) {
      void deliverStopNotice({ source, chatId: message.chatId, text: texts().queueFull, key: "queue:" + message.messageId,
        tone: "info", message, clock, signal, stillCurrent: () => !signal.aborted && authorized(store.get()) });
      return;
    }
    const created = store.get().jobs.find(job => job.id === message.messageId);
    if (created && allowed(created)) {
      kickStatus(created.id);
      if ((created.media || groupMediaJobs.has(created.id)) && !statusCardsEnabled) {
        notices.notify(created.chatId, texts().mediaQueued, "media:" + created.id, () => mediaCurrent(created));
      }
    }
    kick();
  }

  async function stop(message: NormalizedMessage) {
    let accepted = false;
    const acceptedState = await admit(draft => {
      if (signal.aborted || !authorized(draft) || isStopEventExpired(message.createdAt, now()) ||
          hasStopRequest(draft.stopRequests ?? [], appId, message.messageId, now())) return;
      draft.stopRequests = rememberStopRequest(draft.stopRequests ?? [], appId, message.messageId, now());
      accepted = true;
    });
    if (!accepted) return;
    const generation = bindingGeneration(acceptedState, message.chatId);
    if (generation === null) return;
    void launchRoleStop(message.chatId, generation, "stop:" + message.messageId, undefined, undefined, message);
  }

  function launchRoleStop(chatId: string, generation: string, noticeKey: string, targetJobId?: string, onDone?: () => void, sourceMessage?: NormalizedMessage, priorityJobId?: string): Promise<void> {
    const binding: Binding = { chatId, ownerOpenId: target.ownerOpenId, agentId: target.agentId, boundAt: target.boundAt };
    const stillCurrent = () => {
      if (signal.aborted) return false;
      const data = store.get();
      return authorized(data) && bindingGeneration(data, chatId) === generation;
    };
    if (!stillCurrent()) {
      onDone?.();
      return Promise.resolve();
    }
    if (queueStops.has(target.agentId)) {
      onDone?.();
      return targetJobId === undefined
        ? deliverStopNotice({ source, chatId, text: texts().stopChanged, key: noticeKey, tone: "info",
          message: sourceMessage, clock, signal, stillCurrent })
        : Promise.resolve();
    }
    queueStops.set(target.agentId, nextJob()?.id);
    const run = async () => {
      const queue = agentQueue(store.get().jobs, target.agentId);
      const matches = (job: Job) => job.chatId === chatId && allowed(job) && core.jobMatchesBinding(job, binding, generation);
      let cancelled: string[] = [];
      if (!priorityJobId && queue.slice(1).some(matches)) {
        await store.update(draft => {
          if (!stillCurrent()) return;
          const result = cancelQueuedJobs(draft.jobs, agentQueue(draft.jobs, target.agentId),
            job => job.id !== targetJobId && matches(job), now());
          draft.jobs = result.jobs;
          cancelled = result.cancelled;
        });
        for (const id of cancelled) kickStatus(id);
        if (queue[0] && matches(queue[0])) statusLane.recordQueueCancellation(targetJobId ?? queue[0].id, cancelled.length);
      }
      const readJobs = () => store.get().jobs.filter(job => matches(job) && !job.stoppedAt && (!targetJobId || job.id === targetJobId));
      const jobs = readJobs();
      const pendingTarget = targetJobId ?? (cancelled.length && queue[0] && matches(queue[0]) ? queue[0].id : undefined);
      const hasPending = pendingTarget !== undefined && jobs.some(job => job.id === pendingTarget && job.dispatch === "pending");
      if (!jobs.length || (!hasPending && (!agent.stopSnapshot || !agent.turnOf || !agent.cancelAgent)) ||
          hasStopInGeneration(chatId, generation)) {
        if (targetJobId === undefined) await deliverStopNotice({ source, chatId, text: stopReceipt(jobs.length ? "stopChanged" : "stopIdle", texts(), cancelled.length), key: noticeKey, tone: "info", message: sourceMessage, clock, signal, stillCurrent });
        else if (jobs.length && !hasStopInGeneration(chatId, generation) && statusCardsEnabled) statusLane.markStopUncertain(targetJobId);
        return;
      }
      const requestKey = (id: string) => store.get().jobs.find(job => job.id === id)?.requestKey ?? id;
      const beforePublish = () => { if (!stillCurrent()) throw new UserFacingError("STOPPED"); };
      let intent: PendingStop | undefined;
      const port: StopAgent = {
        stopSnapshot: (id, active) => (agent.stopSnapshot ? agent.stopSnapshot(id, active) : Promise.resolve(null)),
        turnOf: (id, after, key, active) => (agent.turnOf ? agent.turnOf(id, after, requestKey(key), active) : Promise.resolve(null)),
        ...(agent.turnOrigin ? { turnOrigin: (id: string, after: { epoch: string; seq: number }, key: string, active?: AbortSignal) => agent.turnOrigin!(id, after, requestKey(key), active) } : {}),
        cancelAgent: (id, active) => {
          if (intent) unissuedStops.delete(intent.jobId);
          return agent.cancelAgent ? agent.cancelAgent(id, active) : Promise.reject(new UserFacingError("STOPPED"));
        },
      };
      try {
        let result = await executeStop({ binding, generation, jobs, agent: port, clock, signal, stillCurrent,
          ...(pendingTarget ? {
            reloadJobs: readJobs,
            stopPending: async job => {
              let stoppedPending = false;
              let racedToDispatched = false;
              const changedApprovals: string[] = [];
              try {
                await store.update(draft => {
                  if (!stillCurrent()) return;
                  const current = draft.jobs.find(row => row.id === job.id);
                  if (!current || !allowed(current) || !core.jobMatchesBinding(current, binding, generation) ||
                      current.stoppedAt || current.supersededBy) return;
                  if (current.dispatch !== "pending") {
                    racedToDispatched = true;
                    return;
                  }
                  current.stoppedAt = now();
                  retireJobApprovals(draft, current, changedApprovals);
                  if (priorityJobId) draft.jobs = promoteQueuedJob(draft.jobs, current.agentId, priorityJobId);
                  stoppedPending = true;
                });
              } catch {
                if (!signal.aborted) logDiagnostic("INTERNAL", { operation: "role.stop" });
                return stillCurrent() ? "stopRecordFailed" : "stopChanged";
              }
              if (racedToDispatched) return null;
              if (!stoppedPending) return "stopChanged";
              clearJobDispatchAttempts(job.id);
              for (const id of changedApprovals) approvalLane.kick(id);
              kickQueueStatus(job.id);
              kick(true);
              return "stopDone";
            },
          } : {}),
          prepareCancel: async (job, turnId) => {
            if (!stillCurrent() || hasStopInGeneration(job.chatId, generation) || !allowed(job)) return "stopChanged";
            intent = { jobId: job.id, binding, turnId, generation };
            stopIntents.set(job.id, intent);
            unissuedStops.add(job.id);
            try { await savePendingStop(sidecarRoot, intent, beforePublish); return null; }
            catch {
              unissuedStops.delete(job.id);
              stopIntents.delete(job.id); intent = undefined; kick(); return "stopRecordFailed";
            }
          },
          checkCancel: job => allowed(job) && store.get().jobs.find(row => row.id === job.id)?.reply?.state !== "sent" ? null : "stopChanged",
          onStopped: async job => {
            if (!intent) {
              if (hasStopInGeneration(job.chatId, generation)) return "stopChanged";
              intent = { jobId: job.id, binding, generation };
              stopIntents.set(job.id, intent);
              try { await savePendingStop(sidecarRoot, intent, beforePublish); }
              catch { stopIntents.delete(job.id); kick(); return "stopRecordFailed"; }
            }
            unissuedStops.delete(job.id); // The host already confirmed this turn ended.
            if (!await settleRoleStop(intent, priorityJobId)) return "stopChanged";
          },
        });
        if (intent && stopIntents.has(intent.jobId)) {
          if (unissuedStops.has(intent.jobId)) await releaseRoleStop(intent);
          else recoverRoleStop(intent);
        }
        if (stillCurrent()) {
          if (priorityJobId && result === "stopIdle" &&
              agentQueue(store.get().jobs, target.agentId).some(job => job.id === targetJobId)) {
            result = "stopUncertain";
          }
          const uncertainId = targetJobId ?? intent?.jobId ?? (result === "stopUncertain" ? (readJobs().find(j => j.dispatch === "sending" || j.dispatch === "sent")?.id ?? readJobs()[0]?.id) : undefined);
          if (uncertainId && statusCardsEnabled && (result === "stopUncertain" || (targetJobId !== undefined && (result === "stopRecordFailed" || result === "stopUnverified")))) statusLane.markStopUncertain(uncertainId, targetJobId !== undefined && result === "stopUnverified");
          if (priorityJobId && result === "stopIdle") {
            await store.update(draft => {
              if (stillCurrent()) draft.jobs = promoteQueuedJob(draft.jobs, target.agentId, priorityJobId);
            });
            kickQueueStatus(priorityJobId);
          }
          if (targetJobId === undefined) {
            const text = stopReceipt(result, texts(), cancelled.length);
            await deliverStopNotice({ source, chatId, text, key: noticeKey, tone: stopTone(result), message: sourceMessage, clock, signal, stillCurrent });
          }
        }
      } catch {
        if (!signal.aborted) logDiagnostic("INTERNAL", { operation: "role.stop" });
        if (!intent) return;
        if (unissuedStops.has(intent.jobId)) await releaseRoleStop(intent);
        else recoverRoleStop(intent);
      }
    };
    let work!: Promise<void>;
    work = run()
      .catch(() => { if (!signal.aborted) logDiagnostic("INTERNAL", { operation: "role.stop" }); })
      .finally(() => {
        queueStops.delete(target.agentId);
        onDone?.();
        kick(true);
        stopWork.delete(work);
      });
    stopWork.add(work);
    return work;
  }

  async function releaseRoleStop(entry: PendingStop) {
    while (!signal.aborted && stopIntents.has(entry.jobId)) {
      try {
        await clearPendingStop(sidecarRoot, entry.jobId);
        unissuedStops.delete(entry.jobId);
        stopIntents.delete(entry.jobId); kick(); return;
      } catch {
        if (!signal.aborted) logDiagnostic("INTERNAL", { operation: "role.stop.journalClear" });
        await wait(2000, signal).catch(() => {});
      }
    }
  }

  async function settleRoleStop(entry: PendingStop, priorityJobId?: string) {
    let settled = false;
    const changedApprovals: string[] = [];
    await store.update(draft => {
      const job = draft.jobs.find(row => row.id === entry.jobId);
      if (!job || !stopEntryMatches(entry, job) || !ownsJob(job)) return;
      if (job.reply?.state !== "sent") job.stoppedAt ??= now();
      retireJobApprovals(draft, job, changedApprovals);
      if (priorityJobId) draft.jobs = promoteQueuedJob(draft.jobs, job.agentId, priorityJobId);
      settled = true;
    });
    if (!settled) return false;
    clearJobDispatchAttempts(entry.jobId);
    for (const id of changedApprovals) approvalLane.kick(id);
    await clearPendingStop(sidecarRoot, entry.jobId);
    stopIntents.delete(entry.jobId);
    kickQueueStatus(entry.jobId);
    replyPoll?.abort();
    kick(true);
    return true;
  }

  function stopEntryMatches(entry: PendingStop, job: Job) {
    return job.appId === appId && entry.binding.chatId === job.chatId &&
      entry.binding.agentId === target.agentId && job.agentId === target.agentId &&
      entry.binding.ownerOpenId === target.ownerOpenId && job.ownerOpenId === target.ownerOpenId &&
      entry.binding.boundAt === target.boundAt &&
      (entry.generation === undefined || entry.generation === job.boundAt);
  }

  function hasStopInGeneration(chatId: string, generation: Job["boundAt"]) {
    const jobs = store.get().jobs;
    return [...stopIntents.values()].some(entry => {
      const job = jobs.find(row => row.id === entry.jobId);
      // Older journals used the role binding time; their job retains the conversation generation.
      return !!job && job.chatId === chatId && job.boundAt === generation && stopEntryMatches(entry, job);
    });
  }

  function recoverRoleStop(entry: PendingStop) {
    let work!: Promise<void>;
    work = (async () => {
      while (!signal.aborted && stopIntents.has(entry.jobId)) {
        const job = store.get().jobs.find(row => row.id === entry.jobId);
        if (!job || job.stoppedAt || job.reply?.state === "sent") {
          try {
            await clearPendingStop(sidecarRoot, entry.jobId);
            stopIntents.delete(entry.jobId); kick(); return;
          } catch {
            if (!signal.aborted) logDiagnostic("INTERNAL", { operation: "role.stop.journalClear" });
            await wait(2000, signal).catch(() => {});
            continue;
          }
        }
        if (!stopEntryMatches(entry, job)) {
          logDiagnostic("INTERNAL", { operation: "role.stop.journalBindingChanged" });
          return;
        }
        try {
          const snapshot = entry.turnId && await agent.stopSnapshot?.(job.agentId, signal);
          if (!ownsJob(job)) {
            if (entry.turnId && snapshot && turnHasStopped(snapshot, entry.turnId)) {
              await clearPendingStop(sidecarRoot, entry.jobId);
              stopIntents.delete(entry.jobId); kick(); return;
            }
            await wait(2000, signal).catch(() => {});
            continue;
          }
          if (!entry.turnId || (snapshot && turnHasStopped(snapshot, entry.turnId))) {
            await settleRoleStop(entry); return;
          }
        } catch { if (signal.aborted) return; }
        await wait(2000, signal).catch(() => {});
      }
    })().catch(() => {
      if (!signal.aborted) logDiagnostic("INTERNAL", { operation: "role.stop" });
    }).finally(() => {
      stopWork.delete(work);
    });
    stopWork.add(work);
  }

  async function membership(event: MembershipEvent) {
    if (!canDispatch()) return;
    const key = "membership:" + hash([event.eventId]);
    await admit(draft => {
      if (!canDispatch()) return;
      if (core.isSeen(draft.seen, key)) return;
      draft.seen = core.remember(draft.seen, key);
      const sessions = draft.roleSessions ??= [];
      const session = sessions.find(entry => entry.chatId === event.chatId);
      const next = { chatId: event.chatId, generation: randomUUID(), active: event.kind === "bot_added" };
      if (session) Object.assign(session, next);
      else sessions.push(next);
      const binding = draft.bindings.find(row => row.chatId === event.chatId);
      if (binding && event.kind === "bot_removed") {
        binding.boundAt = nextBindingGeneration(binding.boundAt, now());
        approvalLane.clearAllAutoAllow();
      }
    });
    kick();
  }

  async function cardAction(action: CardAction): Promise<CardActionResponse> {
    const data = store.get();
    const binding = { chatId: action.chatId, ownerOpenId: target.ownerOpenId, agentId: target.agentId, boundAt: target.boundAt };
    const generation = bindingGeneration(data, action.chatId);
    const stopBindings = generation !== null ? [{ ...binding, boundAt: generation }] : [];
    const priority = judgePriorityAction(data.jobs, action);
    if (priority.kind === "forbidden") return { toast: { type: "error", content: texts().queueOwnerOnly } };
    if (priority.kind === "stale") return { toast: { type: "info", content: texts().queueStale } };
    if (priority.kind === "accept" && (!allowed(priority.job) || !allowed(priority.head))) {
      return { toast: { type: "info", content: texts().queueStale } };
    }
    const stopVerdict = priority.kind === "accept" ? { kind: "accept" as const, job: priority.head }
      : core.judgeStopCardAction({ ...data, bindings: stopBindings }, action);
    if (stopVerdict.kind !== "ignore") {
      if (stopVerdict.kind === "forbidden") return { toast: { type: "error", content: texts().approvalForbidden } };
      if (stopVerdict.kind === "ended") return { toast: { type: "info", content: texts().cardStopEnded } };
      const job = stopVerdict.job;
      if (generation === null || !allowed(job) || (priority.kind !== "accept" && liveStopCards.get(job.id) !== action.messageId)) {
        return { toast: { type: "info", content: texts().cardStopEnded } };
      }
      if (queueStops.size || cardStopInFlight.has(job.id) || stopIntents.has(job.id) || hasStopInGeneration(job.chatId, generation)) {
        return { toast: { type: "info", content: texts().cardStopping } };
      }
      cardStopInFlight.add(job.id);
      const noticeKey = "stop:card:" + (++cardStopSeq);
      void launchRoleStop(job.chatId, generation, noticeKey, job.id, () => {
        cardStopInFlight.delete(job.id);
        kickStatus(job.id);
      }, undefined, priority.kind === "accept" ? priority.job.id : undefined);
      return { toast: { type: "info", content: texts().cardStopping } };
    }
    const qResp = await dispatchQuestionCardAction({
      state: { ...data, bindings: [binding] }, action, lane: approvalLane, texts: texts(), isCurrent: approvalCurrent,
    });
    if (qResp !== null) return qResp;
    const verdict = core.judgeAction({ ...data, bindings: [binding] }, action);
    if (verdict.kind === "ignore") return {};
    if (verdict.kind === "forbidden") return { toast: { type: "error", content: texts().approvalForbidden } };
    if (verdict.kind === "stale" || !approvalCurrent(verdict.approval)) return { toast: { type: "error", content: texts().approvalStale } };
    if (verdict.kind === "settled") return { card: { type: "raw", data: core.renderApprovalCard(verdict.approval, texts(), approvalLane.metaOf(verdict.approval.id)) } };
    return approvalLane.accept(verdict.approval.id, verdict.choice.id);
  }

  for (const job of store.get().jobs) if (allowed(job)) kickStatus(job.id);
  if (!paused) approvalLane.resume();
  for (const entry of pending) recoverRoleStop(entry);
  return { receive, membership, cardAction, kick,
    currentChatId: () => activeChatId,
    hasStopIntent: (jobId: string) => stopIntents.has(jobId),
    setDispatchHold(held: boolean) {
      dispatchHeld = held;
      if (!held) kick(true);
    },
    async pause() {
      if (!paused) {
        paused = true;
        resumeWait = new Promise<void>(resolve => { releaseWait = resolve; });
      }
      replyFollowUps.abortInFlight();
      workerAbort?.abort();
      await worker;
      await store.drain();
    },
    resume() {
      paused = false;
      releaseWait?.();
      releaseWait = undefined;
      resumeWait = undefined;
      for (const job of store.get().jobs) if (allowed(job)) kickStatus(job.id);
      approvalLane.resume();
      kick();
    },
    drain: async () => {
      replyFollowUps.reset();
      threadDestinations.reset();
      unsubscribeMedia();
      if (mediaCleanupTimer !== undefined) clock.clearTimeout(mediaCleanupTimer);
      liveStopCards.clear();
      cardStopInFlight.clear();
      progressInflight.clear();
      progress.clear();
      await Promise.all([statusLane.stop(), approvalLane.stop(), notices.stop(), mediaCleanup]);
      await worker;
      await settleSavedMedia();
      await Promise.allSettled(stopWork);
      for (const jobId of unissuedStops) {
        await clearPendingStop(sidecarRoot, jobId);
        unissuedStops.delete(jobId);
        stopIntents.delete(jobId);
      }
      dispatchAttempts.clear();
      sendingBackoffAttempts.clear();
    },
  };
}

const WELCOME_HOLD_TIMEOUT_MS = 15_000;
type RoleHost = Pick<Awaited<ReturnType<typeof connectLocalDaemon>>, "close" | "connected"> & { agent?: RoleAgent; uploadFile?: Port["uploadFile"] };
export type RoleRuntimeDependencies = {
  home: string;
  newSessionPort?: NewSessionPort;
  sessionSwitch?: {
    saved(scope: RoleSessionScope): SessionConfig | undefined;
    rebind(scope: RoleSessionScope, agentId: string, cwd: string): Promise<string>;
  };
  claimApplication: (appId: string) => Promise<Release>;
  feishuForApp?: (appId: string) => Promise<FeishuDeps>;
  connectRole?: (home: string, options: { clientId: string; signal: AbortSignal }) => Promise<RoleHost>;
  onVerification?: (appId: string, message: NormalizedMessage, signal: AbortSignal) => Promise<void>;
  onRoleReady?: (appId: string) => void;
  provisionedPrivateMedia?: (appId: string, target: RoleTarget) => {
    operationId: string; appId: string; agentId: string; ownerOpenId: string; welcomeChatId?: string;
  } | null;
  importPolicy?: () => "blocked" | "verification-only" | "active";
  importVerificationEvent?: () => string | undefined;
  onImportVerification?: (message: NormalizedMessage, signal: AbortSignal) => void;
  mediaCapabilitiesForApp?: (appId: string) => Promise<MediaCapabilitySource>;
  mediaLocale?: () => Locale;
  botSettings?: {
    port: BotSettingsDaemonPort;
    validateTarget: (appId: string, agentId: string) => boolean;
    roleName: (appId: string) => string;
    roleGeneration: (appId: string) => string;
  };
  statusCards?: boolean;
  cardLimiter?: RateLimiter;
  cardBudget?: SharedCardBudget;
  clock?: Clock;
};

export function createRoleRuntime(role: Role, storage: ReturnType<typeof assembleStorage>, deps: RoleRuntimeDependencies) {
  const appId = role.appId;
  let state: ConnectionState | "stopped" | "not_configured" = "stopped";
  let code: ErrorCode | null = null;
  let generation: AbortController | undefined;
  let generationNumber = 0;
  let connecting: Promise<void> | undefined;
  let channel: FeishuChannel | undefined;
  let host: RoleHost | undefined;
  let release: Release | undefined;
  let verified = false;
  let stopping: Promise<void> | undefined;
  let stopWait: Promise<void> | undefined;
  let cleanupFailure: unknown;
  let cleanupFailed = false;
  let fenced = false;
  let stateLoaded = false;
  let quiescing = false;
  let welcomeHeld = false;
  let welcomeHoldTimer: unknown;
  let ownerPrivateChatId: string | undefined;
  const holdClock: TimerClock = deps.clock ?? systemClock;
  function clearWelcomeHoldTimer() {
    if (welcomeHoldTimer !== undefined) {
      holdClock.clearTimeout(welcomeHoldTimer);
      welcomeHoldTimer = undefined;
    }
  }
  function applyWelcomeHold(held: boolean) {
    clearWelcomeHoldTimer();
    welcomeHeld = held;
    queue?.setDispatchHold(held);
    if (held) {
      welcomeHoldTimer = holdClock.setTimeout(() => {
        welcomeHoldTimer = undefined;
        if (!welcomeHeld) return;
        logDiagnostic("INTERNAL", { operation: "bot.welcomeHoldTimeout" });
        welcomeHeld = false;
        queue?.setDispatchHold(false);
      }, WELCOME_HOLD_TIMEOUT_MS);
    }
  }
  let managementStop: { controller: AbortController; work: Promise<void> } | undefined;
  const clientId = "feishu-bots:" + appId;
  const verificationWork = new Set<Promise<void>>();
  let queue: ReturnType<typeof createRoleQueue> | undefined;
  let mediaTool: ReturnType<typeof createMediaAgentTool> | undefined;
  let f7Tool: ReturnType<typeof createF7AgentTool> | undefined;
  let roleNotices: ReturnType<typeof createNoticeManager> | undefined;
  let noticeTool: ReturnType<typeof createNoticeAgentTool> | undefined;
  const roleLocale = () => deps.mediaLocale?.() ?? "zh-CN";
  const roleSettings = deps.botSettings ? createBotSettingsController({
    locale: roleLocale,
    now: deps.clock ? () => Date.parse(deps.clock!.now()) : undefined,
    isAuthorized: (ownerOpenId, verifiedAt) => {
      const id = storage.state.get().verifiedFeishuIdentity;
      return !!role.target && id?.appId === appId && id.openId === role.target.ownerOpenId &&
        ownerOpenId === role.target.ownerOpenId && (verifiedAt === undefined || id.verifiedAt === verifiedAt);
    },
    deniedToast: () => messages(roleLocale()).approvalForbidden,
    validateTarget: session => !!role.target && session.appId === appId && role.target.agentId === session.agentId &&
      deps.botSettings!.roleGeneration(appId) === session.generation && deps.botSettings!.validateTarget(appId, session.agentId),
    applyPort: deps.botSettings.port,
    readCatalog: () => deps.botSettings!.port.readCatalog(),
    ...(deps.sessionSwitch ? { switchProvider: confirmRoleProviderSwitch, switchUnavailable: () =>
      roleSessionImported() ? messages(roleLocale()).newSessionImported : undefined } : {}),
  }) : undefined;
  let roleExtensions: ReturnType<typeof createExtensions> | undefined;
  let resumeRoleFeatures: (() => Promise<void>) | undefined;
  const canDispatch = () => !deps.importPolicy || deps.importPolicy() === "active";

  // P026-N 接线开始
  const roleSessionAction = createRoleSessionActions();

  function roleSessionScope(chatId: string): RoleSessionScope | undefined {
    if (!deps.sessionSwitch || !deps.botSettings || !role.target || !verified || !canDispatch()) return;
    const data = storage.state.get();
    const identity = data.verifiedFeishuIdentity;
    const target = role.target;
    if (identity?.appId !== appId || identity.openId !== target.ownerOpenId || !identity.verifiedAt ||
        !deps.botSettings.validateTarget(appId, target.agentId)) return;
    const boundAt = roleBindingGeneration(data, target.boundAt, chatId);
    if (!boundAt) return;
    return { appId, chatId, agentId: target.agentId, ownerOpenId: target.ownerOpenId, boundAt,
      generation: deps.botSettings.roleGeneration(appId), verifiedAt: identity.verifiedAt };
  }

  const roleSessionBusy = () => hasRoleSessionWork(storage.state.get(), appId);
  const roleSessionImported = () => role.origin !== "register";

  async function handleRoleSessionMessage(message: NormalizedMessage, active: () => boolean) {
    if (!deps.sessionSwitch || message.postImages?.length || !role.target || !channel) return false;
    const scope = roleSessionScope(message.chatId);
    if (!scope || (message.chatType === "p2p" && isRoleGroupChat(storage.state.get(), message.chatId))) return false;
    const text = roleText(message, scope.ownerOpenId, channel.botOpenId());
    if (!text || !isNewSessionCommand({ ...message, text })) return false;
    const source = channel;
    const current = () => {
      const latest = roleSessionScope(message.chatId);
      return active() && channel === source && latest?.generation === scope.generation &&
        latest.verifiedAt === scope.verifiedAt && matchesSessionBinding(latest, scope);
    };
    let accepted = false;
    await storage.state.update(draft => {
      if (!current() || core.isSeen(draft.seen, message.messageId)) return;
      draft.seen = core.remember(draft.seen, message.messageId);
      accepted = true;
    }, () => { if (!current()) throw new UserFacingError("STOPPED"); });
    if (accepted && current()) {
      const data = roleSessionCommandCard(roleLocale(), scope, roleSessionImported(), roleSessionBusy());
      await source.sendCard(message.chatId, data, core.cardUuid("new-role:" + message.messageId, 0), { beforePost: current });
    }
    return true;
  }

  function handleRoleSessionCallback(action: CardAction, active: () => boolean, signal: AbortSignal) {
    const services = deps.sessionSwitch;
    const oldAgent = host?.agent;
    const readCatalog = deps.botSettings?.port.readCatalog;
    if (!services || !oldAgent || !readCatalog) return {};
    return roleSessionAction(action, {
      locale: roleLocale(), active, scope: roleSessionScope, imported: roleSessionImported,
      busy: roleSessionBusy, daemon: deps.newSessionPort ?? createDaemonNewSessionPort(deps.home, signal),
      saved: services.saved, catalog: () => deps.botSettings!.port.readCatalog(), rebind: services.rebind,
      summarize: id => summarizeSession(oldAgent, id, signal),
      patch: (messageId, data, current) => channel?.patchGuardedCard(messageId, data, () =>
        state === "ready" && current()) ?? Promise.resolve(),
    });
  }

  function roleClosedSessionCard(job: Job) {
    const scope = roleSessionScope(job.chatId);
    return scope && job.agentId === scope.agentId && job.reply
      ? closedSessionReplyCard(job.reply, roleLocale(), scope) : undefined;
  }

  function confirmRoleProviderSwitch(session: BotSettingsSession, resolved: ResolvedSettingsSubmission, provider: string) {
    const scope = roleSessionScope(session.chatId);
    if (!scope || scope.agentId !== session.agentId || scope.generation !== session.generation) {
      return { toast: { type: "error" as const, content: messages(roleLocale()).botSettingsCommandExpired } };
    }
    const m = messages(roleLocale());
    if (roleSessionImported() || roleSessionBusy()) {
      return { toast: { type: "error" as const, content: roleSessionImported() ? m.newSessionImported : m.newSessionBusy } };
    }
    return { card: { type: "raw" as const, data: switchSessionCard(roleLocale(), {
      scope, configVersion: sessionConfigVersion(session.current), provider, model: resolved.modelId,
      thinkingOptionId: resolved.thinkingOptionId,
    }) } };
  }
  // P026-N 接线结束

  const roleF6 = createF6Controller({
    fenceWrites: true,
    clock: { ...systemClock, now: () => new Date().toISOString() },
    runtimeState: () => state === "ready" ? "running" : state === "connecting" ? "starting" :
      state === "not_configured" ? "not_configured" : state === "stopped" ? "stopped" : "error",
    runtimeCode: () => code, generation: () => generationNumber, isLoaded: () => stateLoaded,
    isLive: () => {
      if (!verified || !role.target || state !== "ready" || signalStopped()) return false;
      const identity = storage.state.get().verifiedFeishuIdentity;
      return identity?.appId === appId && identity.openId === role.target.ownerOpenId;
    },
    isStopping: () => signalStopped() || !canDispatch(), hasChannel: () => !!channel,
  });

  function roleGroupBindings(data: PluginState, target: RoleTarget): Binding[] {
    return data.bindings.filter(binding => binding.agentId === target.agentId &&
      binding.ownerOpenId === target.ownerOpenId && data.roleSessions?.find(session => session.chatId === binding.chatId)?.active !== false);
  }

  function privateMediaGrant(chatId: string, data: PluginState) {
    if (!verified || !role.target || state === "stopped" || signalStopped() || isRoleGroupChat(data, chatId)) return null;
    const identity = data.verifiedFeishuIdentity;
    if (identity?.appId !== appId || identity.openId !== role.target.ownerOpenId ||
        identity.verifiedAt !== role.target.boundAt) return null;
    if (roleBindingGeneration(data, role.target.boundAt, chatId) !== role.target.boundAt) return null;
    const grant = deps.provisionedPrivateMedia?.(appId, role.target) ?? null;
    if (!grant) return null;
    const resolvedPrivateChat = ownerPrivateChatId ??
      (grant.welcomeChatId && !isRoleGroupChat(data, grant.welcomeChatId) ? grant.welcomeChatId : undefined);
    if (resolvedPrivateChat && resolvedPrivateChat !== chatId) return null;
    return grant;
  }

  function readRoleF7Session(): F7SessionSnapshot {
    if (signalStopped()) return { kind: "stopped" };
    if (state === "not_configured") return { kind: "not_configured" };
    if (state !== "ready" || !channel || !host?.agent || !role.target || !verified || !canDispatch()) return { kind: "unavailable" };
    const data = storage.state.get();
    const identity = data.verifiedFeishuIdentity;
    if (identity?.appId !== appId || identity.openId !== role.target.ownerOpenId) return { kind: "unavailable" };
    return { kind: "ready", appId, generation: generationNumber, source: channel, bindings: roleGroupBindings(data, role.target) };
  }

  function readRoleMediaSession(): MediaSessionSnapshot {
    if (signalStopped()) return { kind: "stopped" };
    if (state === "not_configured") return { kind: "not_configured" };
    if (state !== "ready" || !channel || !host?.agent || !role.target || !verified || !canDispatch()) return { kind: "unavailable" };
    const data = storage.state.get();
    const identity = data.verifiedFeishuIdentity;
    if (identity?.appId !== appId || identity.openId !== role.target.ownerOpenId) return { kind: "unavailable" };
    const active = host.agent;
    const target = role.target;
    const groupBindings = roleGroupBindings(data, target);
    const activeChat = queue?.currentChatId?.() ?? [...data.jobs].reverse().find(job =>
      job.appId === appId && job.agentId === target.agentId && job.ownerOpenId === target.ownerOpenId &&
      !job.stoppedAt && !job.supersededBy)?.chatId;
    const grant = deps.provisionedPrivateMedia?.(appId, target) ?? null;
    const candidatePrivateChat = ownerPrivateChatId ??
      (grant?.welcomeChatId && !isRoleGroupChat(data, grant.welcomeChatId) ? grant.welcomeChatId : undefined);
    const privateBinding = candidatePrivateChat && privateMediaGrant(candidatePrivateChat, data)
      ? { chatId: candidatePrivateChat, agentId: target.agentId, ownerOpenId: target.ownerOpenId, boundAt: target.boundAt }
      : null;
    const bindings = privateBinding && (
      activeChat === privateBinding.chatId ||
      (!activeChat && groupBindings.length === 0)
    ) ? [privateBinding] : groupBindings;
    return {
      kind: "ready", appId, generation: generationNumber, source: channel, bindings,
      snapshot: async (agentId, activeSignal) => {
        if (agentId !== target.agentId) return null;
        if (typeof active.agentInfo === "function") return active.agentInfo(agentId, activeSignal);
        const snapshot = await active.snapshot(agentId, activeSignal);
        return snapshot ? { archived: snapshot.archived, cwd: null } : null;
      },
    };
  }
  function signalStopped() { return !generation || generation.signal.aborted || state === "stopped"; }
  async function open(signal: AbortSignal, mayStart: () => boolean) {
    let started = false;
    const current = () => !signal.aborted && (started || mayStart());
    const checkCurrent = () => {
      if (!current()) throw new UserFacingError("STOPPED");
    };
    const roleActive = () => current() && canDispatch();
    const checkActive = () => {
      if (!roleActive()) throw new UserFacingError("STOPPED");
    };
    let failure: ErrorCode = "INTERNAL";
    try {
      await storage.state.load();
      stateLoaded = true;
      checkCurrent();
      const initialState = storage.state.get();
      const cfg = initialState.verifiedFeishuIdentity;
      verified = cfg?.appId === appId && (!role.target || cfg.openId === role.target.ownerOpenId);
      ownerPrivateChatId = undefined;
      for (let i = initialState.jobs.length - 1; i >= 0; i--) {
        const job = initialState.jobs[i];
        if (job.appId === appId && job.agentId === role.target?.agentId &&
            job.ownerOpenId === role.target?.ownerOpenId && !isRoleGroupChat(initialState, job.chatId)) {
          ownerPrivateChatId = job.chatId;
          break;
        }
      }
      const credentials = await storage.secrets.read();
      checkCurrent();
      if (!credentials) { state = "not_configured"; return; }
      failure = "FEISHU_AUTH";
      if (credentials.appId !== appId) throw new UserFacingError(failure);
      validateAppId(appId);
      failure = "FEISHU_UNAVAILABLE";
      const adapter = await (deps.feishuForApp?.(appId) ?? loadLark().then(lark => createFeishuDeps(lark)));
      checkCurrent();
      try {
        await probe(credentials, adapter, systemClock, signal);
      } catch (error) {
        checkCurrent();
        if (!(error instanceof UserFacingError) || error.code !== "FEISHU_UNAVAILABLE") throw error;
        await wait(1000, signal);
        checkCurrent();
        await probe(credentials, adapter, systemClock, signal);
      }
      checkCurrent();
      release = await deps.claimApplication(appId);
      checkCurrent();
      const target = verified ? role.target : null;
      if (target) {
        if (storage.state.get().groupCreations.some(op => ["creating", "checking_member", "needs_reconciliation"].includes(op.state) &&
            (op.appId !== appId || op.agentId !== target.agentId || op.openId !== target.ownerOpenId))) {
          throw new UserFacingError("G_NOT_AUTHORIZED");
        }
      }
      let f6Prepared = false;
      const prepareF6 = async () => {
        if (!target || f6Prepared) return;
        await roleF6.onSessionStart(generationNumber, storage.state, appId, roleActive);
        f6Prepared = true;
      };
      if (roleActive()) await prepareF6();
      checkCurrent();
      failure = "PASEO_UNAVAILABLE";
      if (deps.connectRole) host = await deps.connectRole(deps.home, { clientId, signal });
      else {
        const connection = await connectLocalDaemon(deps.home, { clientId, signal });
        host = { ...connection, agent: createAgentPort(connection) };
      }
      checkCurrent();
      if (target) {
        if (!host.agent || !await host.agent.receiptsSupported()) throw new UserFacingError("PASEO_UNAVAILABLE");
        checkCurrent();
        const snapshot = await host.agent.snapshot(target.agentId, signal);
        checkCurrent();
        if ((!snapshot || snapshot.archived) && !deps.sessionSwitch) throw new UserFacingError("AGENT_GONE");
      }
      failure = "FEISHU_UNAVAILABLE";
      channel = new FeishuChannel(credentials, adapter, true);
      if (target && host.agent) {
        const baseCapabilities = await (deps.mediaCapabilitiesForApp?.(appId) ?? Promise.resolve(createMediaCapabilities(storage.sidecarRoot)));
        await baseCapabilities.load();
        const capabilities: MediaCapabilitySource = {
          load: check => baseCapabilities.load(check),
          snapshot: () => baseCapabilities.snapshot(),
          approve(binding, checkAppId, capability) {
            const declared = baseCapabilities.approve(binding, checkAppId, capability);
            if (declared) return declared;
            if (checkAppId !== appId || (capability !== "receive_media" && capability !== "send_file")) return null;
            const data = storage.state.get();
            if (!role.target || binding.agentId !== role.target.agentId ||
                binding.ownerOpenId !== role.target.ownerOpenId || binding.boundAt !== role.target.boundAt) return null;
            if (!privateMediaGrant(binding.chatId, data)) return null;
            const bindingId = "provision-dm";
            const declarationBinding = { agentId: binding.agentId, chatId: binding.chatId, boundAt: binding.boundAt, bindingId };
            return {
              declaration: { version: 1, appId, bindings: [declarationBinding], roleSlots: [],
                capabilities: [{ bindingId, capability: "receive_media" }, { bindingId, capability: "send_file" }],
                routes: [], producers: [] },
              declarationBinding,
              binding,
            };
          },
        };
        const pending = await loadPendingStops(storage.sidecarRoot);
        checkCurrent();
        mediaTool = createMediaAgentTool(storage.sidecarRoot, capabilities, readRoleMediaSession, deps.mediaLocale ?? (() => "en"), () => new Date().toISOString(), signal);
        f7Tool = createF7AgentTool(storage.sidecarRoot, readRoleF7Session, deps.mediaLocale ?? (() => "en"), deps.cardBudget);
        const extension = createExtensions({ root: storage.sidecarRoot,
          store: () => ({ get: () => storage.state.get(), update: mutator => storage.state.update(draft => {
            checkActive();
            mutator(draft);
          }, checkActive) }),
          readSession: readRoleF7Session, texts: () => messages(deps.mediaLocale?.() ?? "en"),
          clock: { now: () => new Date().toISOString() }, nowMs: () => performance.now(),
          random: () => randomBytes(16).toString("hex"), ...(deps.cardBudget ? { budget: deps.cardBudget } : {}),
          log: logDiagnostic });
        roleExtensions = extension;
        await extension.start(signal);
        checkCurrent();
        const manager = createNoticeManager({ root: storage.sidecarRoot, allowBackground: true, fenceWrites: true,
          clock: { ...systemClock, now: () => new Date().toISOString() }, readSession: readRoleF7Session,
          consumers: [createGCardsEventConsumer(() => extension)] });
        roleNotices = manager;
        noticeTool = createNoticeAgentTool(manager, deps.mediaLocale ?? (() => "en"));
        signal.addEventListener("abort", () => {
          void manager.closeAndDrain().catch(() => logDiagnostic("INTERNAL", { operation: "role.notices.stop" }));
        }, { once: true });
        queue = createRoleQueue(appId, target, storage.state, host.agent, channel, signal, storage.sidecarRoot,
          pending, capabilities, host.uploadFile, deps.statusCards !== false, deps.mediaLocale ?? (() => "en"), quiescing, deps.cardLimiter, canDispatch, extension, deps.clock,
          next => {
            if (next === "AGENT_UNAVAILABLE") { if (code === null || code === "AGENT_UNAVAILABLE") code = "AGENT_UNAVAILABLE"; }
            else if (code === "AGENT_UNAVAILABLE") code = null;
          }, welcomeHeld, chatId => { ownerPrivateChatId = chatId; }, deps.cardBudget, () => host?.connected(), roleClosedSessionCard);
      }
      const markF6Live = () => {
        if (f6Prepared && state === "ready" && channel && host?.agent) roleF6.onSessionLive(generationNumber, storage.state, channel,
          { snapshot: host.agent.snapshot.bind(host.agent), connected: host.connected.bind(host) }, appId, signal);
      };
      let featureStartup: Promise<void> | undefined;
      resumeRoleFeatures = async () => {
        if (!roleActive()) return;
        return featureStartup ??= (async () => {
          if (!f6Prepared) await prepareF6();
          if (!roleActive()) return;
          markF6Live();
          await roleNotices?.resume();
        })();
      };
      await channel.start(async message => {
        if (!current() || state !== "ready") return;
        if (!canDispatch()) {
          if (!queue && deps.importPolicy?.() === "verification-only" && message.chatType === "p2p" && message.senderType === "user")
            deps.onImportVerification?.(message, signal);
          return;
        }
        if (deps.importVerificationEvent?.() === message.messageId) return;
        if (!message.media && parseIdentityCommand(message.text).kind === "consume") {
          if (message.chatType !== "p2p" || message.senderType !== "user" || message.senderOpenId !== role.target?.ownerOpenId) return;
          const snapshot = storage.state.get();
          const checked = attemptIdentityChallenge(snapshot, appId, message, new Date().toISOString(), hashIdentityCode);
          if (checked.state !== snapshot) await storage.state.update(draft => {
            checkActive();
            const fresh = attemptIdentityChallenge(draft, appId, message, new Date().toISOString(), hashIdentityCode);
            if (fresh.state !== draft) Object.assign(draft, fresh.state);
          }, checkActive);
          return;
        }
        if (await handleRoleSessionMessage(message, roleActive)) return;
        if (queue && roleSettings && deps.botSettings && role.target && !message.media &&
            message.chatType === "p2p" && message.senderType === "user" &&
            message.senderOpenId === role.target.ownerOpenId && isSettingsCommand(message.text)) {
          const snapshot = storage.state.get();
          const id = snapshot.verifiedFeishuIdentity;
          if (id?.appId === appId && id.openId === role.target.ownerOpenId && !isRoleGroupChat(snapshot, message.chatId)) {
            if (core.isSeen(snapshot.seen, message.messageId)) return;
            let accepted = false;
            await storage.state.update(draft => {
              checkActive();
              if (core.isSeen(draft.seen, message.messageId)) return;
              draft.seen = core.remember(draft.seen, message.messageId);
              accepted = true;
            }, checkActive);
            if (!accepted || !roleActive() || !channel) return;
            const settings = deps.botSettings;
            const target = role.target;
            const settingsGeneration = settings.roleGeneration(appId);
            const beforePost = () => {
              if (!roleActive() || !channel || !settings.validateTarget(appId, target.agentId) ||
                  settings.roleGeneration(appId) !== settingsGeneration) return false;
              const data = storage.state.get();
              const identity = data.verifiedFeishuIdentity;
              return identity?.appId === appId && identity.openId === target.ownerOpenId &&
                identity.verifiedAt === id.verifiedAt && !isRoleGroupChat(data, message.chatId);
            };
            const notify = async (key: "botSettingsUnavailable" | "botSettingsModelsUnavailable" | "botSettingsReadFailed") => {
              if (!beforePost()) return;
              await channel?.sendCard(message.chatId, core.noticeCard(messages(roleLocale())[key], "warn"),
                core.cardUuid("settings:" + message.messageId, 0), { beforePost });
            };
            try {
              const [currentConfig, rawCatalog] = await Promise.all([
                settings.port.readConfig(target.agentId),
                settings.port.readCatalog(),
              ]);
              if (!beforePost() || !channel) return;
              if (!currentConfig || currentConfig.archived) {
                await notify("botSettingsUnavailable");
                return;
              }
              const provider = findProviderInCatalog(rawCatalog, currentConfig.provider);
              if (!provider || !provider.models.length) {
                await notify("botSettingsModelsUnavailable");
                return;
              }
              const inspected = {
                appId,
                agentId: role.target.agentId,
                name: deps.botSettings.roleName(appId),
                generation: settingsGeneration,
                provider,
                current: currentConfig,
              };
              await channel.sendCard(message.chatId, roleSettings.buildCard(inspected, {
                ownerOpenId: target.ownerOpenId, chatId: message.chatId, verifiedAt: id.verifiedAt,
              }, rawCatalog), "settings:" + message.messageId, { beforePost });
            } catch {
              logDiagnostic("INTERNAL", { operation: "bot.dmSettings" });
              await notify("botSettingsReadFailed");
            }
            return;
          }
        }
        if (queue) return queue.receive(message);
        if (deps.onImportVerification) return;
        if (!verified &&
            message.chatType === "p2p" && message.senderType === "user" && !message.media && message.text.trim()) {
          const verify = deps.onVerification?.(appId, message, signal);
          if (!verify) return;
          verificationWork.add(verify);
          try { await verify; } finally { verificationWork.delete(verify); }
        }
      }, async event => {
        if (!current() || state !== "ready" || !canDispatch()) return;
        if (event.kind === "bot_removed" && storage.state.get().groupCreations.some(op =>
          op.appId === appId && op.chatId === event.chatId && op.state === "checking_member")) {
          let cancel: string | null = null;
          await storage.state.update(draft => {
            checkActive();
            cancel = roleF6.onBotRemoved(draft, appId, event.chatId, new Date().toISOString());
          }, checkActive);
          if (!roleActive()) return;
          if (cancel) roleF6.cancelOperation(cancel);
        }
        await queue?.membership(event);
      }, next => {
        if (!current()) return;
        state = next;
        if (next === "ready" && canDispatch()) {
          markF6Live();
          queue?.kick(true); roleNotices?.kick();
          if (verified) deps.onRoleReady?.(appId);
        }
        code = next === "lost" || next === "failed" ? "FEISHU_UNAVAILABLE" : (code === "AGENT_UNAVAILABLE" ? code : null);
      }, async action => {
        if (!roleActive() || state !== "ready") return {};
        if (isNewSessionAction(action.value)) return handleRoleSessionCallback(action, roleActive, signal);
        if (roleSettings?.isBotSettingsAction(action.value)) {
          const active = () => roleActive() && state === "ready";
          const pending = roleSettings.handleAction(action, active).then(response => response ?? {});
          return respondWithLatePatch(pending, data => channel?.patchGuardedCard(action.messageId, data, () =>
            active() && roleSettings.sessionCurrent(action)) ?? Promise.resolve());
        }
        const result = await roleExtensions?.action(action, appId);
        if (result) return result;
        return roleActive() && state === "ready" ? await queue?.cardAction(action) ?? {} : {};
      }, appId, undefined, undefined, current);
      checkCurrent();
      await resumeRoleFeatures();
      checkCurrent();
      started = true;
    } catch (error) {
      if (signal.aborted) return;
      const retired = !current();
      generation?.abort();
      state = "failed";
      code = retired ? null : error instanceof UserFacingError ? error.code : failure;
      try { await close(); } catch (cleanupError) {
        cleanupFailed = true;
        cleanupFailure = cleanupError;
        throw cleanupError;
      }
      if (retired) {
        state = "stopped";
        connecting = undefined;
      }
    }
  }

  async function close() {
    applyWelcomeHold(false);
    const socketResult = Promise.allSettled([channel?.stop()]);
    const draining = queue?.drain();
    const stoppingTasks = managementStop?.work.then(() => {}, () => {});
    const stoppingMedia = mediaTool?.stop();
    mediaTool = undefined;
    f7Tool?.stop();
    f7Tool = undefined;
    const stoppingNotices = roleNotices?.closeAndDrain();
    const stoppingExtensions = roleExtensions?.stop();
    const stoppingF6 = roleF6.stop();
    noticeTool = undefined;
    let graceTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        Promise.allSettled([draining, stoppingMedia, stoppingTasks, stoppingNotices, stoppingExtensions, stoppingF6]),
        new Promise<void>(resolve => { graceTimer = setTimeout(resolve, 1000); }),
      ]);
    } finally { clearTimeout(graceTimer); }
    const workResults = Promise.allSettled([host?.close(), draining, stoppingMedia, stoppingTasks, stoppingNotices, stoppingExtensions, stoppingF6]);
    const results = [...await socketResult, ...await workResults];
    const failed = results.find(result => result.status === "rejected");
    if (failed?.status === "rejected") throw failed.reason;
    channel = undefined;
    host = undefined;
    await Promise.allSettled(verificationWork);
    queue = undefined;
    roleNotices = undefined;
    roleExtensions = undefined;
    resumeRoleFeatures = undefined;
    roleF6.onSessionReset();
    await storage.drain();
    await release?.();
    release = undefined;
  }

  function start(mayStart: () => boolean = () => true): Promise<void> {
    if (!mayStart()) return Promise.resolve();
    if (stopping) return stopping.then(() => start(mayStart));
    if (cleanupFailed) return Promise.reject(cleanupFailure);
    if (fenced) {
      storage.state.reopen();
      fenced = false;
    }
    if (connecting && state !== "failed" && state !== "not_configured") return connecting;
    if (connecting) return stop().then(() => start(mayStart));
    state = "connecting";
    code = null;
    generationNumber++;
    generation = new AbortController();
    return connecting = open(generation.signal, mayStart);
  }

  function stop() {
    if (stopWait) return stopWait;
    applyWelcomeHold(false);
    generation?.abort();
    managementStop?.controller.abort();
    // Initiate socket shutdown immediately, without letting a hung close delay
    // cancellation of the other resources. close() observes and retries it.
    void Promise.allSettled([channel?.stop()]);
    stopping = (async () => {
      // Startup rejection must not suppress retrying its failed cleanup.
      await Promise.allSettled([connecting]);
      await close();
      connecting = undefined;
      state = "stopped";
      code = null;
    })().then(() => { cleanupFailed = false; cleanupFailure = undefined; }, error => {
      cleanupFailed = true;
      cleanupFailure = error;
      throw error;
    }).finally(() => { stopping = undefined; stopWait = undefined; });
    const cleanup = stopping;
    // Keep the application lease until every old operation has actually closed.
    // A timed-out stop can return to the host, but a restart waits for cleanup.
    stopWait = (async () => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const result = await Promise.race([cleanup.then(() => "closed" as const),
          new Promise<"timeout">(resolve => { timer = setTimeout(() => resolve("timeout"), 1650); })]);
        if (result === "timeout") {
          logDiagnostic("INTERNAL", { operation: "role.stop.timeout" });
          void cleanup.catch(() => logDiagnostic("INTERNAL", { operation: "role.stop.late" }));
          fenced = true;
          // Revocation only touches the old rename's unique temporary path.
          // The lease stays held until the old write chain itself settles.
          void storage.state.close().catch(() => logDiagnostic("INTERNAL", { operation: "role.stop.revoke" }));
        }
      } finally { clearTimeout(timer); }
    })();
    return stopWait;
  }

  async function stopInFlight(tasks: string[], signal: AbortSignal) {
    const pending = await loadPendingStops(storage.sidecarRoot);
    signal.throwIfAborted();
    if (tasks.some(id => queue?.hasStopIntent(id))) throw new Error("Role stop intent requires reconciliation");
    for (const entry of pending) {
      const job = storage.state.get().jobs.find(item => item.id === entry.jobId);
      if (job?.stoppedAt) await clearPendingStop(storage.sidecarRoot, entry.jobId);
      else if (!tasks.includes(entry.jobId)) throw new Error("Role stop intent requires reconciliation");
    }
    if (!tasks.length) return;
    if (!role.target) throw new Error("Role stop unavailable");
    const target = role.target;
    const current = generation;
    const activeSignal = current && !current.signal.aborted ? AbortSignal.any([signal, current.signal]) : signal;
    const stillCurrent = () => {
      if (activeSignal.aborted || generation !== current) return false;
      const identity = storage.state.get().verifiedFeishuIdentity;
      return identity?.appId === appId && identity.openId === target.ownerOpenId;
    };
    if (!stillCurrent()) throw new UserFacingError("STOPPED");
    let recoveryHost: RoleHost | undefined;
    try {
      if (!current || current.signal.aborted) {
        if (deps.connectRole) recoveryHost = await deps.connectRole(deps.home, { clientId, signal: activeSignal });
        else {
          const connection = await connectLocalDaemon(deps.home, { clientId, signal: activeSignal });
          recoveryHost = { ...connection, agent: createAgentPort(connection) };
        }
      }
      if (!stillCurrent()) throw new UserFacingError("STOPPED");
      const agent = (recoveryHost ?? host)?.agent;
      if (!agent?.stopSnapshot || !agent.turnOf || !agent.cancelAgent) throw new Error("Role stop unavailable");
      await stopRoleTasks({ root: storage.sidecarRoot, appId, target, store: storage.state,
        agent: { stopSnapshot: agent.stopSnapshot.bind(agent), turnOf: agent.turnOf.bind(agent), cancelAgent: agent.cancelAgent.bind(agent),
          ...(agent.turnOrigin ? { turnOrigin: agent.turnOrigin.bind(agent) } : {}) },
        tasks, pending, stillCurrent, signal: activeSignal });
    } finally {
      if (recoveryHost) await recoveryHost.close();
    }
  }

  function requireRoleF6Operation(operationId: string) {
    if (!stateLoaded) throw new UserFacingError("STOPPED");
    const op = storage.state.get().groupCreations.find(row => row.id === operationId);
    if (!role.target || !op || op.appId !== appId || op.agentId !== role.target.agentId || op.openId !== role.target.ownerOpenId) {
      throw new UserFacingError("G_NOT_AUTHORIZED");
    }
  }

  return {
    mediaToolFor: (agentId: string) => mediaTool?.approved(agentId) ? mediaTool.tool : undefined,
    f7ToolFor: (agentId: string) => {
      const session = readRoleF7Session();
      return session.kind === "ready" && f7Tool?.approved(agentId, session) ? f7Tool.tool : undefined;
    },
    noticeToolFor: (agentId: string) => noticeTool?.approved(agentId) ? noticeTool.tool : undefined,
    f6: { ...roleF6.api, get: () => ({ ...roleF6.api.get(), ...(role.target ? { agentId: role.target.agentId } : {}),
      pinNeedsConfiguration: (storage.state.get().gCardInstances ?? []).some(card => card.appId === appId && card.pin === "needs_configuration") }),
      create: (...args: Parameters<typeof roleF6.api.create>) => {
      if (!role.target || args[0].agentId !== role.target.agentId) throw new UserFacingError("G_NOT_AUTHORIZED");
      return roleF6.api.create(...args);
    }, retry: (input: Parameters<typeof roleF6.api.retry>[0]) => {
      requireRoleF6Operation(input.operationId);
      return roleF6.api.retry(input);
    }, abandon: (input: Parameters<typeof roleF6.api.abandon>[0]) => {
      requireRoleF6Operation(input.operationId);
      return roleF6.api.abandon(input);
    } },
    start, stop,
    async stopAndConfirm() { await stop(); await stopping; },
    kick: () => {
      if (!canDispatch()) return;
      queue?.resume();
      // The formal import socket can be ready before the active journal entry is published.
      void resumeRoleFeatures?.().catch(() => logDiagnostic("INTERNAL", { operation: "role.features.resume" }));
    },
    async unconfirmed() {
      if (!stateLoaded) { await storage.state.load(); stateLoaded = true; }
      const data = storage.state.get();
      const tasks = new Set(roleInFlightTasks(data, appId));
      return data.jobs.filter(job => tasks.has(job.id))
        .map(job => ({ eventId: job.id, observedAt: job.createdAt }));
    },
    async inFlightTasks() {
      if (!stateLoaded) { await storage.state.load(); stateLoaded = true; }
      return roleInFlightTasks(storage.state.get(), appId);
    },
    async validateEnable() {
      if (!stateLoaded) { await storage.state.load(); stateLoaded = true; }
      if ((await loadPendingStops(storage.sidecarRoot)).length) throw new Error("Role stop requires reconciliation");
      const identity = storage.state.get().verifiedFeishuIdentity;
      const credentials = await storage.secrets.read();
      if (!role.target || !identity?.verifiedAt || identity.appId !== appId || identity.openId !== role.target.ownerOpenId || credentials?.appId !== appId) throw new Error("Role identity or credentials unavailable");
    },
    async withQuiesced<T>(work: () => Promise<T>) {
      quiescing = true;
      try {
        await queue?.pause();
        return await work();
      } finally {
        quiescing = false;
        const activeQueue = queue;
        if (activeQueue && !signalStopped()) {
          const pending = await loadPendingStops(storage.sidecarRoot);
          // Role journals already gate their own conversation generation.
          if (!signalStopped() && pending.every(entry => activeQueue.hasStopIntent(entry.jobId))) activeQueue.resume();
        }
      }
    },
    stopInFlight(tasks: string[]) {
      const controller = new AbortController();
      const work = stopInFlight(tasks, controller.signal);
      managementStop = { controller, work };
      return work.finally(() => { managementStop = undefined; });
    },
    async dispose() {
      await stop();
      await stopping;
      await storage.close();
      await storage.drain();
    },
    setProvisionTarget(next: Role) {
      if (signalStopped() && state === "stopped" && next.appId === appId) role = next;
      else throw new Error("Role is still running");
    },
    setWelcomeHold(held: boolean) {
      applyWelcomeHold(held);
    },
    /** P023: the bot name Feishu reports for this app, read with its own credentials (null when unknown). */
    async readBotName(signal: AbortSignal): Promise<string | null> {
      const credentials = await storage.secrets.read();
      if (!credentials || credentials.appId !== appId) return null;
      const adapter = await (deps.feishuForApp?.(appId) ?? loadLark().then(lark => createFeishuDeps(lark)));
      return probe(credentials, adapter, systemClock, signal);
    },
    /** P023: the name the running connection read from Feishu when it started. */
    botName: () => channel?.botName() ?? null,
    sendProvisionWelcome(ownerOpenId: string, card: object, uuid: string, current: () => boolean, onChatId?: (chatId: string) => void) {
      const source = channel;
      const token = generation;
      return source?.sendGuardedPrivateCard(ownerOpenId, card, uuid, () =>
        channel === source && generation === token && !signalStopped() && state === "ready" &&
        !!queue && !quiescing && role.target?.ownerOpenId === ownerOpenId && current(),
        chatId => { ownerPrivateChatId = chatId; onChatId?.(chatId); });
    },
    pushWelcomeFollowUp(messageId: string, contents: readonly string[], current: () => boolean) {
      const source = channel;
      const token = generation;
      if (!source || !token) return;
      pushWelcomeFollowUps({
        channel: source, appId, messageId, contents, signal: token.signal,
        stillCurrent: () => channel === source && generation === token && !signalStopped() && state === "ready" && !!queue && !quiescing && current(),
      });
    },
    status: () => ({ appId, connection: state, code, clientId, hostConnected: host?.connected() === true,
      mode: verified ? "verified" : "verification" }),
    /** Read-only snapshot of local jobs, pending approvals, and session availability for the G1 dashboard. */
    async readDashboardStatus(): Promise<{ pendingApprovals: number; inFlightTasks: number; sessionClosed: boolean }> {
      if (!stateLoaded) { await storage.state.load(); stateLoaded = true; }
      const local = readRoleLocalStatus(storage.state.get(), appId);
      let sessionClosed = code === "AGENT_GONE";
      if (!sessionClosed && role.target && host?.agent) {
        try {
          const snap = await within(host.agent.snapshot(role.target.agentId, generation?.signal), 1500, generation?.signal);
          if (!snap || snap.archived) sessionClosed = true;
        } catch {
          // Transient timeout or transport error does not prove the session is closed.
        }
      }
      return { ...local, sessionClosed };
    },
  };
}

type ProbeInput = RpcInput<typeof credentialsTest>;
interface Dependencies {
  roleOwned?: (agentId: string) => boolean;
  managementAvailable?: () => boolean;
  managementService?: () => ManagementService | undefined;
  managementSettings?: ManagementSettingsPort;
  setupRegisterApp?: RegisterApp;
  onProvisionRegistrationSettled?: (operationId: string) => void;
  prepareStorage?: () => Promise<ReturnType<typeof assembleStorage>>;
  ownerUnion?: OwnerUnionStore;
  withIdentityLock?<T>(work: () => Promise<T>): Promise<T>;
  assertLegacyApp?(appId: string): Promise<void>;
  assertRegistrationApp?(appId: string): Promise<void>;
  provisionSecrets?: (appId: string) => ReturnType<typeof assembleStorage>["secrets"];
  claimApplication?: (appId: string) => Promise<() => Promise<void>>;
  home: string; root: string; connect?: (signal: AbortSignal) => Promise<Port>;
  newSessionPort?: NewSessionPort;
  channel?: (cred: Credentials) => FeishuChannel;
  clock?: Clock;
  monotonic?: () => number;
  preferences?: PreferenceSource;
  feishu?: FeishuDeps;
  timeZone?: string;
  statusCards?: boolean;
  streaming?: boolean;
  approvals?: boolean;
  random?: () => string;
  eventConsumers?: readonly GEventConsumer[];
  slotResolver?: GSlotBindingResolver;
  cardBudget?: SharedCardBudget;
  cardLimiter?: RateLimiter;
  noticePollMs?: number;
  mediaCapabilities?: MediaCapabilitySource;
}

export type RuntimeStatus = {
  state: "stopped" | "not_configured" | "starting" | "running" | "error";
  code: ErrorCode | null; bindings: number; pendingJobs: number;
};

// 停止命令的提示卡图标：已停下是绿色完成，没在做事或已换任务是蓝色信息，结果拿不准是橙色提醒。
function stopTone(result: StopResult): "ok" | "info" | "warn" {
  return result === "stopDone" ? "ok" : result === "stopIdle" || result === "stopChanged" ? "info" : "warn";
}

export type RoleLocalStatus = {
  pendingApprovals: number;
  inFlightTasks: number;
};

/** P026-G1: read-only summary of one role bot's persisted local jobs and active approval cards. */
export function readRoleLocalStatus(state: PluginState, appId: string): RoleLocalStatus {
  const pendingApprovals = state.approvals.filter(
    approval => approval.appId === appId && ACTIVE_APPROVAL_STATES.has(approval.state),
  ).length;
  const inFlightTasks = roleInFlightTasks(state, appId).length;
  return { pendingApprovals, inFlightTasks };
}

function createQuestionFallbackRunner(clock: Clock, jobs: () => readonly Job[]) {
  type Attempt = { grace: QuestionGrace | null; claimed: boolean; answerIn?: "group" | "private" };
  const attempts = new Map<string, Attempt>();
  return {
    track(id: string) {
      const saved = new Set(jobs().map(job => job.id));
      for (const key of attempts.keys()) if (!saved.has(key)) attempts.delete(key);
      attempts.set(id, { grace: null, claimed: false });
    },
    clear() { attempts.clear(); },
    hasClaim(id: string) { return attempts.get(id)?.claimed === true; },
    ownsCancellation(id: string) { return attempts.get(id)?.answerIn !== undefined; },
    delay(id: string, normal: number) {
      const attempt = attempts.get(id);
      if (!attempt?.grace || attempt.claimed) return normal;
      return Math.max(0, Math.min(normal, 1000, attempt.grace.deadline - Date.parse(clock.now())));
    },
    labels(id: string, texts: QuestionFallbackTexts) {
      const answerIn = attempts.get(id)?.answerIn;
      if (!answerIn) return undefined;
      return { title: texts.cardQuestionFallback,
        detail: answerIn === "group" ? texts.cardQuestionFallbackGroup : texts.cardQuestionFallbackPrivate };
    },
    async probe(
      agent: Pick<AgentPort, "questionFallback" | "cancelAgent">, job: Job, key: string, signal: AbortSignal,
      texts: () => QuestionFallbackTexts, group: boolean, commit: (job: Job) => Promise<void>, current: () => boolean,
    ): Promise<boolean> {
      const attempt = attempts.get(job.id);
      if (!attempt || attempt.claimed || !agent.questionFallback || !agent.cancelAgent || !job.after || !current()) return false;
      const now = Date.parse(clock.now());
      const due = attempt.grace !== null && attempt.grace.deadline <= now;
      let observed;
      try {
        observed = await agent.questionFallback(job.agentId, job.after, key, due, signal);
      } catch {
        // A failed timeline read cannot confirm an uninterrupted grace period.
        attempt.grace = null;
        return false;
      }
      if (signal.aborted || attempts.get(job.id) !== attempt || !current()) return false;
      if (observed === "unsupported" || observed === "permission") {
        attempts.delete(job.id);
        return false;
      }
      if (!observed) {
        attempt.grace = null;
        return false;
      }
      const previous = attempt.grace;
      attempt.grace = questionGrace(previous, observed.callId, now);
      if (!due || attempt.grace !== previous) return false;

      // Claim before the remote call. An uncertain cancellation must never be retried here.
      attempt.claimed = true;
      attempt.answerIn = group ? "group" : "private";
      try {
        await agent.cancelAgent(job.agentId, signal);
        if (signal.aborted || attempts.get(job.id) !== attempt || !current()) {
          attempt.answerIn = undefined;
          return false;
        }
        const content = formatQuestionFallback(observed.input, observed.text, group, texts());
        await commit(core.queueReply(job, content, clock.now()));
        return true;
      } catch (error) {
        attempt.answerIn = undefined;
        if (!signal.aborted) logDiagnostic(isConnectionError(error) ? "PASEO_UNAVAILABLE" : "INTERNAL",
          { operation: "job.questionFallback" });
        return false;
      }
    },
  };
}
