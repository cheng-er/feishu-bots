import { fillTemplate, note } from "../../shared/card-kit.ts";
import { agentQueue, PRIORITIZE_JOB, queueAhead } from "../core/queue.ts";
import * as core from "../core/index.ts";
import { UserFacingError, type ErrorCode } from "../core/errors.ts";
import {
  applyStreamOp, cardSequence, newStreamMemory, nextBodyOp, statusOpFor, BODY_GAP_MS, STREAM_OFF_MS, type StreamMemory, type StreamOp,
} from "../core/stream-card.ts";
import type { AgentProgress, CardkitResult, EntityResult, ProgressStep, SendResult } from "../core/types.ts";
import { logDiagnostic } from "../diag/log.ts";
import type { TimerClock } from "../paseo/deadline.ts";
import type { StateStore } from "../store/state-store.ts";
import type { CardView, Job, StatusCard } from "../../shared/state.ts";
import { createRateLimiter, type RateLimiter } from "./rate-gate.ts";
import { createStatusImages } from "./status-images.ts";
import type { SharedCardBudget } from "../extensions/budget.ts";
const DIAG_COOLDOWN_MS = 300_000;
const FINAL_KINDS = new Set<CardView["kind"]>(["done", "stopped", "cancelled", "failed"]);

function sameView(a: CardView | null, b: CardView | null): boolean {
  if (a === null || b === null) return a === b;
  return a.kind === b.kind && a.endedAt === b.endedAt;
}

export interface StatusLaneDeps {
  store: StateStore;
  channel: StatusChannel;
  clock: TimerClock & { now(): string };
  texts: () => core.StatusCardTexts & Partial<Record<
    "cardSuperseded" | "cardQueueAhead" | "cardQueueOtherChat" | "cardQueueFirst" | "cardQueueCancelled" | "cardStopQueueCount" | "cardStopUnverified", string>>;
  progressOf: (jobId: string) => AgentProgress | null;
  questionFallbackOf?: (jobId: string) => { title: string; detail: string } | undefined;
  isActive: () => boolean;
  limiter?: RateLimiter;
  timeZone?: string;
  streaming?: boolean;
  previewOf?: (jobId: string) => string | null;
  isStopped?: (job: Job) => boolean;
  isStopInFlight?: (jobId: string) => boolean; cardBudget?: SharedCardBudget; appId?: string | (() => string | undefined); budgetNow?: () => number;
  onCreateFailed?: (job: Job) => void; onCardCreated?: (jobId: string, messageId: string) => void; onCardClosed?: (jobId: string) => void;
}

interface QueueView {
  ahead: number;
  headInOtherChat: boolean;
}

interface JobContext extends QueueView {
  job: Job;
  now: string;
  view: CardView; steps?: readonly ProgressStep[]; warning?: { unverified: boolean };
}

type CollapseFailure = { cardId: string; nextCard: StatusCard; unknown: boolean };
/** Independent serial lane that creates and patches best-effort Feishu status cards. */
export function createStatusLane(deps: StatusLaneDeps) {
  const queue = new Set<string>();
  const waitTimers = new Map<string, unknown>();
  const limiter = deps.limiter ?? createRateLimiter(deps.clock);
  const lastDiag = new Map<string, number>();
  const laneAbort = new AbortController();
  const pendingEntityViews = new Map<string, CardView>();
  const streams = new Map<string, StreamMemory>();
  const sessionCards = new Set<string>();
  const collapseFailures = new Map<string, CollapseFailure>();
  const jobSteps = new Map<string, readonly ProgressStep[]>();
  const shownStepCounts = new Map<string, number>();
  const stopWarnings = new Map<string, NonNullable<JobContext["warning"]>>();
  const stoppedQueueCounts = new Map<string, number>();
  const shownQueue = new Map<string, QueueView>();
  const shownStopUncertain = new Set<string>();
  const pendingFallbackBudget = new Set<string>();
  const BUDGET_BUSY_WAIT_MS = 250;
  const PANEL_BUDGET_INTERVALS = { globalMs: 0, chatMs: 0 };
  const channel = deps.channel;
  const entity = deps.streaming === true && channel.createCardEntity && channel.sendCardEntity &&
    channel.updateCardEntity && channel.streamCardContent && channel.setCardStreaming
    ? channel as Required<StatusChannel> : null;
  let streamOffUntil: number | null = null;
  let stopped = false;
  let kickTimer: unknown | undefined;
  let running: Promise<void> | undefined;

  function active(): boolean {
    return !stopped && deps.isActive();
  }

  function nowMs(): number {
    return Date.parse(deps.clock.now());
  }

  const budgetNow = deps.budgetNow ?? nowMs;

  function tryPanelBudget(chatId: string): { ok: true; release: () => void } | { ok: false; waitMs: number } {
    const budget = deps.cardBudget;
    if (!budget || typeof budget.admit !== "function") return { ok: true, release: () => {} };
    const appId = typeof deps.appId === "function" ? deps.appId() : deps.appId;
    if (!appId) return { ok: true, release: () => {} };
    const admitted = budget.admit(appId, chatId, budgetNow(), PANEL_BUDGET_INTERVALS);
    if (admitted.kind === "ok") {
      let released = false;
      return {
        ok: true,
        release() {
          if (released) return;
          released = true;
          budget.release(appId);
        },
      };
    }
    return {
      ok: false,
      waitMs: admitted.kind === "rate_limited" ? Math.max(1, admitted.retryAfterMs) : BUDGET_BUSY_WAIT_MS,
    };
  }

  function disablePanelsProcessWide(errorCode: string, messageId: string) {
    processPanelsDisabled = true;
    if (!processPanelFallbackLogged) {
      processPanelFallbackLogged = true;
      logDiagnostic("FEISHU_REJECTED", { operation: "statusCard.panelFallback", errorCode, messageId });
    }
  }

  function reportDiag(code: ErrorCode, operation: string) {
    const time = nowMs();
    if (time - (lastDiag.get(operation) ?? -Infinity) >= DIAG_COOLDOWN_MS) {
      lastDiag.set(operation, time);
      logDiagnostic(code, { operation });
    }
  }

  function reportFailure(result: SendResult, operation: "statusCard.create" | "statusCard.patch" | "statusCard.entity" | "statusCard.stream") {
    if (result.kind === "rate_limited") reportDiag("FEISHU_RATE_LIMIT", operation);
    else if (result.kind === "rejected") reportDiag("FEISHU_REJECTED", operation);
    else if (result.kind === "unknown") reportDiag("FEISHU_UNAVAILABLE", operation);
  }

  async function waitForSlot(): Promise<void> {
    return limiter.waitForSlot(laneAbort.signal, active);
  }

  function recordCall() {
    limiter.record();
  }

  const images = createStatusImages({
    async upload(bytes, name) {
      await waitForSlot();
      if (!active()) return null;
      recordCall();
      return deps.channel.uploadImage(bytes, name);
    },
    now: nowMs,
    isActive: active,
    onFailure: () => reportDiag("FEISHU_UNAVAILABLE", "statusCard.image"),
  });

  function readContext(jobId: string): JobContext | null {
    const snapshot = deps.store.get();
    const job = snapshot.jobs.find(j => j.id === jobId);
    if (!job) return null;
    const queue = agentQueue(snapshot.jobs, job.agentId).filter(j => !deps.isStopped?.(j));
    const ahead = queueAhead(queue, job);
    const headInOtherChat = ahead > 0 && queue[0].chatId !== job.chatId;
    const progress = deps.progressOf(jobId);
    const now = deps.clock.now();
    const cancellationPending = deps.isStopInFlight?.(job.id) ||
      snapshot.jobs.some(row => row.interruptOf === job.id && row.legacyResult === undefined);
    // The existing completed layout also clears an interrupted streaming preview.
    const view: CardView = job.supersededBy
      ? { kind: "done", endedAt: job.supersededBy.at }
      : job.turnEnded === "canceled" && !cancellationPending && !deps.questionFallbackOf?.(job.id) &&
          job.stoppedAt === undefined && !deps.isStopped?.(job)
        ? { kind: "stopped", endedAt: job.card?.shown?.endedAt ?? now }
        : core.desiredView(job, { ahead: ahead > 0 || (job.dispatch !== "pending" && queue.findIndex(row => row.id === job.id) > 0), progress, now });
    let steps: readonly ProgressStep[] | undefined;
    if (!entity && !processPanelsDisabled) {
      if (!FINAL_KINDS.has(view.kind)) {
        if (progress?.turnFound && Array.isArray(progress.steps)) jobSteps.set(jobId, progress.steps);
      } else if (progress?.turnFound && Array.isArray(progress.steps) && progress.steps.length > (jobSteps.get(jobId)?.length ?? 0)) {
        jobSteps.set(jobId, progress.steps);
      }
      const cached = jobSteps.get(jobId);
      if (cached && cached.length > 0) steps = cached;
    }
    const warning = !FINAL_KINDS.has(view.kind) && !shownStopUncertain.has(jobId) ? stopWarnings.get(jobId) : undefined;
    return { job, now, view, ahead, headInOtherChat, steps, warning };
  }

  function cardTexts(job: Job): core.StatusCardTexts {
    const texts = deps.texts();
    const question = deps.questionFallbackOf?.(job.id);
    if (question) return { ...texts, cardDone: question.title, cardDoneDetail: question.detail };
    return job.supersededBy && texts.cardSuperseded ? { ...texts, cardDone: texts.cardSuperseded } : texts;
  }

  function renderCard(ctx: JobContext, options: Parameters<typeof core.renderStatusCard>[1]): object {
    const texts = deps.texts();
    const labels = { ...options.texts };
    const cancelledInQueue = ctx.job.stoppedAt !== undefined && ctx.job.dispatch === "failed" && ctx.job.after === null;
    if (cancelledInQueue && texts.cardQueueCancelled) labels.cardCancelled = texts.cardQueueCancelled;
    const queueLabel = ctx.headInOtherChat ? texts.cardQueueOtherChat : texts.cardQueueAhead;
    if (ctx.ahead && queueLabel) labels.cardQueuedDetail = fillTemplate(queueLabel, { count: ctx.ahead });
    const jobId = ctx.view.kind === "queued" && ctx.headInOtherChat ? null : options.jobId;
    const card = core.renderStatusCard(ctx.view, { ...options, jobId, texts: labels }) as {
      body: { elements: object[] };
    };
    if (ctx.view.kind === "queued" && texts.cardQueueFirst && jobId) {
      const row = card.body.elements[0] as { columns: Array<{ elements: object[] }> };
      row.columns[1].elements = [{
        tag: "button", type: "default", size: "small", text: { tag: "plain_text", content: texts.cardQueueFirst },
        behaviors: [{ type: "callback", value: { action: PRIORITIZE_JOB, jobId } }],
      }];
    }
    if (ctx.warning) {
      const warning = ctx.warning.unverified && texts.cardStopUnverified
        ? texts.cardStopUnverified
        : texts.cardStopUncertain + " · " + texts.cardStopUncertainDetail;
      card.body.elements.push(note(warning));
    }
    const count = stoppedQueueCounts.get(ctx.job.id);
    if (ctx.view.kind === "cancelled" && count && texts.cardStopQueueCount) {
      card.body.elements.push(note(fillTemplate(texts.cardStopQueueCount, { count })));
    }
    return card;
  }

  async function writeCard(jobId: string, card: StatusCard, collapsed = false): Promise<boolean> {
    if (!active()) return false;
    if (!deps.store.get().jobs.some(j => j.id === jobId)) return false;
    let written = false;
    await deps.store.update(draft => {
      if (!active()) return;
      const target = draft.jobs.find(j => j.id === jobId);
      if (!target) return;
      // Replace only the card field so concurrent worker reply updates are preserved.
      target.card = card;
      if (collapsed) {
        target.previewCollapsed = true;
        delete target.previewCollapseState;
        delete target.previewCollapseAt;
      }
      written = true;
    });
    return written;
  }

  function clearWait(jobId: string) {
    const timer = waitTimers.get(jobId);
    if (timer !== undefined) {
      deps.clock.clearTimeout(timer);
      waitTimers.delete(jobId);
    }
  }

  function scheduleWait(jobId: string, at: string, now: string) {
    clearWait(jobId);
    if (!active()) return;
    const delay = Math.max(0, Date.parse(at) - Date.parse(now));
    const timer = deps.clock.setTimeout(() => {
      waitTimers.delete(jobId);
      kick(jobId);
    }, delay);
    waitTimers.set(jobId, timer);
  }

  function queueChanged(ctx: JobContext): boolean {
    const shown = shownQueue.get(ctx.job.id);
    return ctx.view.kind === "queued" &&
      (ctx.ahead !== shown?.ahead || ctx.headInOtherChat !== shown.headInOtherChat);
  }

  function decideStep(ctx: JobContext): core.CardStep {
    const rawStep = core.nextCardStep(ctx.job, ctx.view, ctx.now);
    const uncreated = ctx.job.card === null || ctx.job.card.messageId === null;
    if (FINAL_KINDS.has(ctx.view.kind) && (rawStep.kind === "create" || (rawStep.kind === "wait" && uncreated))) {
      return { kind: "abandon" as const };
    }
    if ((ctx.warning || queueChanged(ctx)) && ctx.job.card !== null && !ctx.job.card.closed && ctx.job.card.messageId !== null) {
      return Date.parse(ctx.now) < Date.parse(ctx.job.card.nextAt)
        ? { kind: "wait" as const, at: ctx.job.card.nextAt }
        : { kind: "patch" as const };
    }
    if (rawStep.kind === "none" && !entity && !processPanelsDisabled &&
        ctx.job.card !== null && !ctx.job.card.closed && ctx.job.card.messageId !== null &&
        !FINAL_KINDS.has(ctx.view.kind)) {
      const count = ctx.steps?.length ?? 0;
      const shownCount = shownStepCounts.get(ctx.job.id) ?? 0;
      if (count > 0 && count !== shownCount) {
        return Date.parse(ctx.now) < Date.parse(ctx.job.card.nextAt)
          ? { kind: "wait" as const, at: ctx.job.card.nextAt }
          : { kind: "patch" as const };
      }
    }
    if (rawStep.kind === "none" && !entity && pendingFallbackBudget.has(ctx.job.id) &&
        ctx.job.card !== null && !ctx.job.card.closed && ctx.job.card.messageId !== null) {
      return Date.parse(ctx.now) < Date.parse(ctx.job.card.nextAt)
        ? { kind: "wait" as const, at: ctx.job.card.nextAt }
        : { kind: "patch" as const };
    }
    return rawStep;
  }

  type RecheckResult = { ok: true; ctx: JobContext } | { ok: false; abandon?: JobContext };

  function recheckSync(jobId: string, expected: "create" | "patch"): RecheckResult {
    if (!active()) return { ok: false };
    const latest = readContext(jobId);
    if (!latest) {
      pendingFallbackBudget.delete(jobId);
      return { ok: false };
    }
    if (!active()) return { ok: false };
    if (latest.job.card?.closed) pendingFallbackBudget.delete(jobId);
    const step = decideStep(latest);
    if (step.kind === expected) return { ok: true, ctx: latest };
    if (step.kind === "abandon") return { ok: false, abandon: latest };
    if (step.kind === "wait") scheduleWait(jobId, step.at, latest.now);
    return { ok: false };
  }

  async function abandonChecked(jobId: string, check: { abandon?: JobContext }): Promise<void> {
    if (check.abandon) {
      await finishCardStep(jobId, check.abandon, "abandon", null);
    }
  }

  async function finishCardStep(jobId: string, ctx: JobContext, step: "create" | "patch" | "abandon", result: SendResult | null,
    viewUnconfirmed = false, collapsed = false) {
    if (!active()) return;
    if (result && result.kind !== "sent") reportFailure(result, step === "create" ? "statusCard.create" : "statusCard.patch");
    const nextCard = core.applyCardStep(ctx.job.card, step, result, ctx.view, step === "abandon" ? ctx.now : deps.clock.now());
    if (viewUnconfirmed) nextCard.shown = null;
    const wrote = await writeCard(jobId, nextCard, collapsed);
    if (!wrote || !active()) return;
    if (nextCard.closed && nextCard.messageId === null &&
        ((step === "create" && result?.kind !== "sent") ||
         (step === "abandon" && !FINAL_KINDS.has(ctx.view.kind)))) {
      deps.onCreateFailed?.(ctx.job);
    }
    if (result?.kind === "sent") {
      shownStepCounts.set(jobId, ctx.steps?.length ?? 0);
      if (ctx.view.kind === "queued") {
        shownQueue.set(jobId, { ahead: ctx.ahead, headInOtherChat: ctx.headInOtherChat });
      } else shownQueue.delete(jobId);
      if (ctx.warning && stopWarnings.get(jobId) === ctx.warning) shownStopUncertain.add(jobId);
      else if (!ctx.warning && shownStopUncertain.delete(jobId)) stopWarnings.delete(jobId);
      pendingFallbackBudget.delete(jobId);
    }
    if (nextCard.closed || (result?.kind === "rejected" && result.code === "STOPPED")) {
      pendingFallbackBudget.delete(jobId);
    }
    const activatedQueueCard = ctx.job.card?.shown?.kind === "queued" && ctx.view.kind !== "queued";
    if ((step === "create" || activatedQueueCard) && result?.kind === "sent" && !nextCard.closed && nextCard.messageId !== null) {
      deps.onCardCreated?.(jobId, nextCard.messageId);
    }
    if (nextCard.closed) {
      shownStepCounts.delete(jobId);
      jobSteps.delete(jobId);
      stopWarnings.delete(jobId);
      stoppedQueueCounts.delete(jobId);
      shownQueue.delete(jobId);
      shownStopUncertain.delete(jobId);
      deps.onCardClosed?.(jobId);
      if (nextCard.cardId !== null) {
        pendingEntityViews.delete(nextCard.cardId);
        streams.delete(nextCard.cardId);
        sessionCards.delete(nextCard.cardId);
      }
      return;
    }
    const post = readContext(jobId);
    const stepsChanged = !entity && !processPanelsDisabled && post !== null &&
      !FINAL_KINDS.has(post.view.kind) &&
      (post.steps?.length ?? 0) > 0 &&
      (post.steps?.length ?? 0) !== (shownStepCounts.get(jobId) ?? 0);
    const fallbackPending = !entity && pendingFallbackBudget.has(jobId);
    const previewReady = entity && deps.previewOf && nextCard.cardId !== null && result?.kind === "sent";
    if (post && (post.warning || queueChanged(post) || !sameView(nextCard.shown, post.view) || stepsChanged || fallbackPending || previewReady)) kick(jobId);
  }

  async function runEntitySend(jobId: string) {
    await waitForSlot();
    const check = recheckSync(jobId, "create");
    if (!check.ok) {
      await abandonChecked(jobId, check);
      return;
    }
    const { job } = check.ctx;
    const cardId = job.card?.cardId;
    if (cardId == null) return;
    const createdView = pendingEntityViews.get(cardId);
    recordCall();
    const result = await entity!.sendCardEntity(job.chatId, cardId, core.statusCardUuid(jobId));
    if (!active()) return;
    if (result.kind === "sent") {
      pendingEntityViews.delete(cardId);
      if (createdView) {
        streams.set(cardId, newStreamMemory(true));
        sessionCards.add(cardId);
      }
    }
    // A restored entity can still display its original view, which we no longer know.
    await finishCardStep(jobId, { ...check.ctx, view: createdView ?? check.ctx.view }, "create", result,
      createdView === undefined && result.kind === "sent");
  }

  async function runCreate(jobId: string, initialCtx: JobContext): Promise<void> {
    if (entity && initialCtx.job.card?.cardId != null) {
      await runEntitySend(jobId);
      return;
    }
    if (initialCtx.job.card === null) {
      const wroteInit = await writeCard(jobId, core.newStatusCard(initialCtx.now));
      if (!wroteInit || !active()) return;
    }

    let fetchedSpinner = initialCtx.view.kind !== "queued";
    let spinnerKey: string | null = fetchedSpinner ? await images.spinner() : null;
    if (!active()) return;
    await waitForSlot();
    let check = recheckSync(jobId, "create");
    if (!check.ok) {
      await abandonChecked(jobId, check);
      return;
    }

    if (check.ctx.view.kind !== "queued" && !fetchedSpinner) {
      fetchedSpinner = true;
      spinnerKey = await images.spinner();
      if (!active()) return;
      await waitForSlot();
      check = recheckSync(jobId, "create");
      if (!check.ok) {
        await abandonChecked(jobId, check);
        return;
      }
    }

    if (entity && (streamOffUntil === null || Date.parse(check.ctx.now) >= streamOffUntil)) {
      const { job, view } = check.ctx;
      const payload = renderCard(check.ctx, {
        texts: deps.texts(), timeZone: deps.timeZone, spinnerKey: view.kind === "queued" ? null : spinnerKey, entity: true, jobId,
        updatedAt: check.ctx.now,
      });
      recordCall();
      const created = await entity.createCardEntity(payload);
      if (!active()) return;
      if (created.kind === "created") {
        const wrote = await writeCard(jobId, { ...job.card!, cardId: created.cardId });
        if (wrote && active()) {
          pendingEntityViews.set(created.cardId, view);
          await runEntitySend(jobId);
        }
        return;
      }
      if (created.kind === "rejected") streamOffUntil = nowMs() + STREAM_OFF_MS;
      reportFailure(created, "statusCard.entity");
      await waitForSlot();
      check = recheckSync(jobId, "create");
      if (!check.ok) {
        await abandonChecked(jobId, check);
        return;
      }
      if (check.ctx.view.kind !== "queued" && !fetchedSpinner) {
        fetchedSpinner = true;
        spinnerKey = await images.spinner();
        if (!active()) return;
        await waitForSlot();
        check = recheckSync(jobId, "create");
        if (!check.ok) {
          await abandonChecked(jobId, check);
          return;
        }
      }
    }

    // Stay synchronous from the final active/context/step check into the channel call.
    let latest = check.ctx;
    const withPanel = !entity && !processPanelsDisabled && Boolean(latest.steps?.length);
    const needsBudget = withPanel || pendingFallbackBudget.has(jobId);
    let releaseBudget: (() => void) | null = null;
    if (needsBudget) {
      const admission = tryPanelBudget(latest.job.chatId);
      if (!admission.ok) {
        scheduleWait(jobId, new Date(nowMs() + admission.waitMs).toISOString(), latest.now);
        return;
      }
      releaseBudget = admission.release;
    }
    const payload = renderCard(latest, {
      texts: deps.texts(),
      timeZone: deps.timeZone,
      spinnerKey: latest.view.kind === "queued" ? null : spinnerKey,
      jobId,
      updatedAt: latest.now,

      ...(withPanel ? { steps: latest.steps } : {}),
    });
    recordCall();
    let result: SendResult;
    try {
      result = await deps.channel.sendCard(latest.job.chatId, payload, core.statusCardUuid(latest.job.id), { silent: true });
    } finally {
      releaseBudget?.();
      releaseBudget = null;
    }
    if (withPanel && result.kind === "rejected" && result.code !== "STOPPED") {
      disablePanelsProcessWide(result.code, latest.job.id);
      pendingFallbackBudget.add(jobId);
      await waitForSlot();
      const retry = recheckSync(jobId, "create");
      if (!retry.ok) {
        await abandonChecked(jobId, retry);
        const cur = readContext(jobId);
        if (!cur || cur.job.card?.closed || cur.job.card?.messageId !== null) pendingFallbackBudget.delete(jobId);
        return;
      }
      const fallbackAdmission = tryPanelBudget(retry.ctx.job.chatId);
      if (!fallbackAdmission.ok) {
        scheduleWait(jobId, new Date(nowMs() + fallbackAdmission.waitMs).toISOString(), retry.ctx.now);
        return;
      }
      latest = { ...retry.ctx, steps: undefined };
      const fallback = renderCard(latest, {
        texts: deps.texts(),
        timeZone: deps.timeZone,
        spinnerKey: latest.view.kind === "queued" ? null : spinnerKey,
        jobId,
        updatedAt: latest.now,

      });
      recordCall();
      try {
        result = await deps.channel.sendCard(latest.job.chatId, fallback, core.statusCardUuid(latest.job.id), { silent: true });
      } finally {
        fallbackAdmission.release();
      }
    }
    await finishCardStep(jobId, withPanel && !processPanelsDisabled ? latest : { ...latest, steps: undefined }, "create", result);
  }

  function streamMemory(cardId: string): StreamMemory {
    const current = streams.get(cardId);
    if (current) return current;
    const restored = newStreamMemory(false);
    streams.set(cardId, restored);
    return restored;
  }

  function hasConfirmedStreamState(cardId: string): boolean {
    const mem = streams.get(cardId);
    if (!mem) return false;
    if (mem.hasBody && typeof mem.body === "string" && mem.body.trim() !== "") return true;
    return sessionCards.has(cardId);
  }

  async function performStreamOp(
    ctx: JobContext, cardId: string, mem: StreamMemory, op: StreamRequest,
    options: Parameters<typeof core.renderStatusCard>[1],
  ): Promise<CardkitResult | undefined> {
    const seq = cardSequence(ctx.job.createdAt, ctx.now, mem.seq, mem.bump);
    if (seq === null) {
      streams.set(cardId, { ...mem, broken: true });
      return { kind: "rejected", code: "SEQUENCE_EXHAUSTED" };
    }
    const kit = entity!;
    recordCall();
    let result: CardkitResult;
    if (op.kind === "put") {
      const card = renderCard(ctx, { ...options, entity: true, body: op.body });
      result = await kit.updateCardEntity(cardId, card, seq);
    } else if (op.kind === "content") {
      result = await kit.streamCardContent(cardId, op.element, op.content, seq);
    } else {
      result = await kit.setCardStreaming(cardId, core.streamSettings(op.kind === "settings_on", options.texts), seq);
    }
    if (!active()) return;
    streams.set(cardId, applyStreamOp(mem, op, result, { now: deps.clock.now(), seq }));
    return result;
  }

  async function partialFinalStatus(jobId: string, ctx: JobContext): Promise<void> {
    const card = ctx.job.card;
    if (!card || card.cardId === null) return;
    if (Date.parse(ctx.now) < Date.parse(card.nextAt)) {
      scheduleWait(jobId, card.nextAt, ctx.now);
      return;
    }
    await waitForSlot();
    if (!active()) return;
    const latest = readContext(jobId);
    if (!latest || latest.job.card?.cardId !== card.cardId) return;
    if (!FINAL_KINDS.has(latest.view.kind)) return;
    const mem = streamMemory(card.cardId);
    const seq = cardSequence(latest.job.createdAt, latest.now, mem.seq, mem.bump);
    if (seq === null) return;
    recordCall();
    const result = await entity!.streamCardContent(card.cardId, "st", core.finalStatusText(latest.view, cardTexts(latest.job), deps.timeZone), seq);
    if (!active()) return;
    streams.set(card.cardId, { ...mem, seq: Math.max(mem.seq, seq) });
    if (result.kind === "ok") {
      await finishCardStep(jobId, latest, "patch", { kind: "sent", messageId: card.messageId ?? "" });
    } else {
      await finishCardStep(jobId, latest, "patch", result);
    }
  }

  async function collapsePreview(jobId: string, initial: JobContext): Promise<void> {
    const card = initial.job.card;
    if (!card || card.cardId === null) return;
    if (Date.parse(initial.now) < Date.parse(card.nextAt)) {
      scheduleWait(jobId, card.nextAt, initial.now);
      return;
    }
    await waitForSlot();
    if (!active()) return;
    let reserved = false;
    let exhausted = false;
    try {
      await deps.store.update(draft => {
        if (!active()) return;
        const job = draft.jobs.find(row => row.id === jobId);
        if (!job || job.card?.cardId !== card.cardId || !core.shouldCollapsePreview(job)) return;
        const used = Math.max(job.previewCollapseAttempts ?? 0, job.previewCollapseFailures ?? 0);
        if (used >= core.CARD_MAX_FAILURES) {
          job.previewCollapseState = "abandoned";
          delete job.previewCollapseAt;
          exhausted = true;
          return;
        }
        // An unrecorded result may already have reached CardKit. Replays use the remaining wire budget.
        job.previewCollapseAttempts = used + 1;
        job.previewCollapseAt ??= job.card.shown?.endedAt ?? deps.clock.now();
        job.previewCollapseState = "attempting";
        reserved = true;
      });
    } catch {
      reportDiag("INTERNAL", "statusCard.collapseReserve");
      const now = deps.clock.now();
      scheduleWait(jobId, new Date(Date.parse(now) + 1000).toISOString(), now);
      return;
    }
    if (exhausted) {
      streams.delete(card.cardId);
      reportDiag("INTERNAL", "statusCard.collapse");
    }
    if (!reserved || !active()) return;
    const latest = readContext(jobId);
    if (!latest || latest.job.card?.cardId !== card.cardId || !core.shouldCollapsePreview(latest.job) ||
        latest.view.kind !== "done") return;
    const collapseView = { ...latest.view, endedAt: latest.job.previewCollapseAt ?? latest.view.endedAt };
    const options = { texts: deps.texts(), timeZone: deps.timeZone, jobId };
    const mem = streamMemory(card.cardId);
    const op = core.statusOpFor(mem, latest.view, options.texts, false);
    if (op.kind === "none" || op.kind === "wait") return;
    const result = await performStreamOp({ ...latest, view: collapseView }, card.cardId, mem, op, options);
    if (!result || !active()) return;
    if (op.kind === "settings_off" && result.kind === "ok") {
      // Streaming configuration succeeded without attempting the body replacement.
      try {
        await deps.store.update(draft => {
          const target = draft.jobs.find(row => row.id === jobId);
          if (target?.card?.cardId === card.cardId && target.previewCollapseAttempts !== undefined) {
            target.previewCollapseAttempts -= 1;
          }
        });
      } catch {
        reportDiag("INTERNAL", "statusCard.collapseReserve");
      }
      kick(jobId);
      return;
    }
    if (op.kind === "put" && result.kind === "ok") {
      try {
        await finishCardStep(jobId, { ...latest, view: collapseView }, "patch",
          { kind: "sent", messageId: latest.job.card!.messageId! }, false, true);
      } catch {
        scheduleWait(jobId, new Date(Date.parse(latest.now) + 1000).toISOString(), latest.now);
      }
      return;
    }
    if (result.kind === "ok") return;
    reportFailure(result, "statusCard.patch");
    const nextCard = core.applyCardStep(latest.job.card, "patch", result, collapseView, deps.clock.now());
    const failure = { cardId: card.cardId, nextCard, unknown: result.kind === "unknown" };
    collapseFailures.set(jobId, failure);
    await settleCollapseFailure(jobId, failure);
  }

  async function settleCollapseFailure(jobId: string, failure: CollapseFailure) {
    let written = false;
    let abandoned = false;
    try {
      await deps.store.update(draft => {
        const target = draft.jobs.find(row => row.id === jobId);
        if (!active() || target?.card?.cardId !== failure.cardId || !core.shouldCollapsePreview(target)) return;
        target.card = failure.nextCard;
        target.previewCollapseFailures = Math.min(core.CARD_MAX_FAILURES, (target.previewCollapseFailures ?? 0) + 1);
        abandoned = (target.previewCollapseAttempts ?? 0) >= core.CARD_MAX_FAILURES;
        target.previewCollapseState = abandoned ? "abandoned" : failure.unknown ? "attempting" : "retry";
        if (abandoned) delete target.previewCollapseAt;
        written = true;
      });
    } catch {
      reportDiag("INTERNAL", "statusCard.collapseSettle");
      const now = deps.clock.now();
      scheduleWait(jobId, new Date(Date.parse(now) + 1000).toISOString(), now);
      return;
    }
    collapseFailures.delete(jobId);
    if (!written || !active()) return;
    if (abandoned) {
      streams.delete(failure.cardId);
      reportDiag("INTERNAL", "statusCard.collapse");
    } else {
      scheduleWait(jobId, failure.nextCard.nextAt, deps.clock.now());
    }
  }

  async function runPatch(jobId: string, initialCtx: JobContext): Promise<void> {
    // 终态卡用飞书标准图标，不上传图片；只有进行中（排队除外）才要转圈图。
    const wantsSpinner = (ctx: JobContext) => core.badgeFor(ctx.view.kind) === null && ctx.view.kind !== "queued";
    let spinnerKey: string | null = null;
    let fetchedSpinner = false;
    if (wantsSpinner(initialCtx)) {
      fetchedSpinner = true;
      spinnerKey = await images.spinner();
    }

    if (!active()) return;
    await waitForSlot();
    let check = recheckSync(jobId, "patch");
    if (!check.ok) {
      await abandonChecked(jobId, check);
      return;
    }
    if (!check.ctx.job.card?.messageId) return;

    if (wantsSpinner(check.ctx) && !fetchedSpinner) {
      fetchedSpinner = true;
      spinnerKey = await images.spinner();
      if (!active()) return;
      await waitForSlot();
      check = recheckSync(jobId, "patch");
      if (!check.ok) {
        await abandonChecked(jobId, check);
        return;
      }
      if (!check.ctx.job.card?.messageId) return;
    }

    // Stay synchronous from the final active/context/step check into the channel call.
    const latest = check.ctx;
    if (entity && latest.job.card?.cardId != null && FINAL_KINDS.has(latest.view.kind) &&
        (core.shouldCollapsePreview(latest.job) ||
          (core.keepsPreview(latest.job, latest.view) && !hasConfirmedStreamState(latest.job.card.cardId)) ||
          latest.job.previewCollapseState === "abandoned")) {
      kick(jobId);
      return;
    }
    const finalBadge = core.badgeFor(latest.view.kind);
    const options = {
      texts: cardTexts(latest.job),
      timeZone: deps.timeZone,
      spinnerKey: finalBadge || latest.view.kind === "queued" ? null : spinnerKey,
      keepBody: core.keepsPreview(latest.job, latest.view),
      jobId,
      updatedAt: latest.now,

    };
    const card = latest.job.card!;
    if (entity && card.cardId !== null) {
      const mem = streamMemory(card.cardId);
      const fullUpdate = latest.warning || shownStopUncertain.has(jobId) ||
        latest.view.kind === "queued" || card.shown?.kind === "queued";
      const rawOp = fullUpdate
        ? (mem.mode !== "off" ? ({ kind: "settings_off" } as const) : ({ kind: "put", body: mem.hasBody ? mem.body : null } as const))
        : statusOpFor(mem, latest.view, options.texts, core.keepsPreview(latest.job, latest.view));
      if (rawOp.kind === "none" || rawOp.kind === "wait") return;
      const op = rawOp.kind === "content" && rawOp.element === "st"
        ? { ...rawOp, content: core.renderStatusLine(latest.view, options.texts, latest.now, deps.timeZone) }
        : rawOp;
      const result = await performStreamOp(latest, card.cardId, mem, op, options);
      if (!result || !active()) return;
      if (op.kind === "settings_off" && result.kind === "ok") {
        // With streaming off, the next status operation is a full update.
        await runPatch(jobId, latest);
        return;
      }
      await finishCardStep(jobId, latest, "patch", result.kind === "ok"
        ? { kind: "sent", messageId: card.messageId! } : result);
      return;
    }
    const withPanel = !processPanelsDisabled && Boolean(latest.steps?.length);
    const needsBudget = withPanel || pendingFallbackBudget.has(jobId);
    let releaseBudget: (() => void) | null = null;
    if (needsBudget) {
      const admission = tryPanelBudget(latest.job.chatId);
      if (!admission.ok) {
        scheduleWait(jobId, new Date(nowMs() + admission.waitMs).toISOString(), latest.now);
        return;
      }
      releaseBudget = admission.release;
    }
    const payload = renderCard(latest, withPanel ? { ...options, steps: latest.steps } : options);
    recordCall();
    let result: SendResult;
    try {
      result = await deps.channel.patchCard(card.messageId!, payload);
    } finally {
      releaseBudget?.();
      releaseBudget = null;
    }
    let settledCtx = withPanel ? latest : { ...latest, steps: undefined };
    if (withPanel && result.kind === "rejected" && result.code !== "STOPPED") {
      disablePanelsProcessWide(result.code, card.messageId!);
      pendingFallbackBudget.add(jobId);
      await waitForSlot();
      if (!active()) return;
      const fresh = readContext(jobId);
      if (!fresh || !fresh.job.card?.messageId || fresh.job.card.closed) {
        pendingFallbackBudget.delete(jobId);
        return;
      }
      const fallbackAdmission = tryPanelBudget(fresh.job.chatId);
      if (!fallbackAdmission.ok) {
        scheduleWait(jobId, new Date(nowMs() + fallbackAdmission.waitMs).toISOString(), fresh.now);
        return;
      }
      const freshBadge = core.badgeFor(fresh.view.kind);
      const fallback = renderCard(fresh, {
        texts: cardTexts(fresh.job),
        timeZone: deps.timeZone,
        spinnerKey: freshBadge || fresh.view.kind === "queued" ? null : spinnerKey,
        keepBody: core.keepsPreview(fresh.job, fresh.view),
        jobId,
        updatedAt: fresh.now,

      });
      settledCtx = { ...fresh, steps: undefined };
      recordCall();
      try {
        result = await deps.channel.patchCard(fresh.job.card.messageId, fallback);
      } finally {
        fallbackAdmission.release();
      }
    }
    await finishCardStep(jobId, settledCtx, "patch", result);
  }

  function bodyCard(ctx: JobContext, step: core.CardStep) {
    const card = ctx.job.card;
    if (!card || card.cardId === null || card.messageId === null || card.closed || card.shown === null) return null;
    if (step.kind !== "none" && !(step.kind === "wait" && sameView(card.shown, ctx.view))) return null;
    return { cardId: card.cardId, shown: card.shown };
  }

  async function runBody(jobId: string, ctx: JobContext, step: core.CardStep, previewOf: NonNullable<StatusLaneDeps["previewOf"]>) {
    const card = bodyCard(ctx, step);
    if (!card) return;
    const op = nextBodyOp(streamMemory(card.cardId), { body: previewOf(jobId), view: card.shown, now: ctx.now });
    if (op.kind === "none") return;
    if (op.kind === "wait") {
      const at = step.kind === "wait" && step.at < op.at ? step.at : op.at;
      scheduleWait(jobId, at, ctx.now);
      return;
    }
    const spinnerKey = op.kind === "put" ? await images.spinner() : null;
    await waitForSlot();
    if (!active()) return;
    const latest = readContext(jobId);
    if (!latest || !active()) return;
    const current = bodyCard(latest, decideStep(latest));
    if (!current || current.cardId !== card.cardId) {
      kick(jobId);
      return;
    }
    const mem = streamMemory(current.cardId);
    const checkedOp = nextBodyOp(mem, { body: previewOf(jobId), view: current.shown, now: latest.now });
    if (checkedOp.kind !== op.kind) {
      kick(jobId);
      return;
    }
    const result = await performStreamOp({ ...latest, view: current.shown }, current.cardId, mem, checkedOp,
      { texts: deps.texts(), timeZone: deps.timeZone, spinnerKey, jobId, updatedAt: latest.now });
    if (!result || !active()) return;
    if (result.kind === "ok") {
      kick(jobId);
    } else {
      reportFailure(result, "statusCard.stream");
      const now = deps.clock.now();
      const at = new Date(Date.parse(now) + BODY_GAP_MS).toISOString();
      if (step.kind !== "wait" || step.at > at || !waitTimers.has(jobId)) scheduleWait(jobId, at, now);
    }
  }

  async function processJob(jobId: string): Promise<void> {
    clearWait(jobId);
    if (!active()) return;
    const failure = collapseFailures.get(jobId);
    if (failure) {
      await settleCollapseFailure(jobId, failure);
      return;
    }
    const ctx = readContext(jobId);
    if (!ctx) {
      pendingFallbackBudget.delete(jobId);
      return;
    }
    if (ctx.job.card?.closed) pendingFallbackBudget.delete(jobId);
    if (ctx.job.previewCollapseState === "abandoned") {
      if (ctx.job.card?.cardId !== null && ctx.job.card?.cardId !== undefined && FINAL_KINDS.has(ctx.view.kind)) {
        await partialFinalStatus(jobId, ctx);
      }
      return;
    }
    if (entity && core.shouldCollapsePreview(ctx.job)) {
      await collapsePreview(jobId, ctx);
      return;
    }
    if (entity && ctx.job.card?.cardId !== null && ctx.job.card?.cardId !== undefined &&
        FINAL_KINDS.has(ctx.view.kind) && core.keepsPreview(ctx.job, ctx.view) &&
        !hasConfirmedStreamState(ctx.job.card.cardId)) {
      await partialFinalStatus(jobId, ctx);
      return;
    }
    const step = decideStep(ctx);

    if (step.kind === "none" || step.kind === "wait") {
      if (step.kind === "wait") scheduleWait(jobId, step.at, ctx.now);
      if (entity && deps.previewOf) await runBody(jobId, ctx, step, deps.previewOf);
      return;
    }
    if (step.kind === "abandon") {
      await finishCardStep(jobId, ctx, "abandon", null);
      return;
    }
    if (step.kind === "create") {
      await runCreate(jobId, ctx);
      return;
    }
    await runPatch(jobId, ctx);
  }

  async function pump(): Promise<void> {
    while (active() && queue.size > 0) {
      const nextId = queue.values().next().value!;
      queue.delete(nextId);
      try {
        await processJob(nextId);
      } catch {
        if (active()) reportDiag("INTERNAL", "statusCard");
      }
    }
  }

  function kick(jobId: string) {
    if (!active()) return;
    queue.add(jobId);
    if (running || kickTimer !== undefined) return;
    kickTimer = deps.clock.setTimeout(() => {
      kickTimer = undefined;
      if (!active()) return;
      running = pump().finally(() => {
        running = undefined;
        if (active() && queue.size > 0 && kickTimer === undefined) {
          const id = queue.values().next().value!;
          kick(id);
        }
      });
    }, 0);
  }

  function markStopUncertain(jobId: string, unverified = false) {
    if (!active()) return;
    const job = deps.store.get().jobs.find(j => j.id === jobId);
    if (!job || job.card?.closed) return;
    stopWarnings.set(jobId, { unverified });
    shownStopUncertain.delete(jobId);
    kick(jobId);
  }

  function stop(): Promise<void> {
    stopped = true;
    laneAbort.abort();
    if (kickTimer !== undefined) {
      deps.clock.clearTimeout(kickTimer);
      kickTimer = undefined;
    }
    for (const timer of waitTimers.values()) deps.clock.clearTimeout(timer);
    waitTimers.clear();
    queue.clear();
    lastDiag.clear();
    pendingEntityViews.clear();
    streams.clear();
    sessionCards.clear();
    collapseFailures.clear();
    jobSteps.clear();
    shownStepCounts.clear();
    stopWarnings.clear();
    shownQueue.clear();
    stoppedQueueCounts.clear();
    shownStopUncertain.clear();
    pendingFallbackBudget.clear();
    streamOffUntil = null;
    images.clear();
    return running ?? Promise.resolve();
  }

  function recordQueueCancellation(jobId: string, count: number) {
    if (count && active()) stoppedQueueCounts.set(jobId, count);
  }

  return { kick, markStopUncertain, recordQueueCancellation, stop };
}

export interface StatusChannel {
  sendCard(chatId: string, card: object, uuid: string,
    options?: { silent?: boolean; beforePost?: () => boolean; guard?: "stop" | "reply" }): Promise<SendResult>;
  patchCard(messageId: string, card: object): Promise<SendResult>;
  uploadImage(bytes: Uint8Array, name: string): Promise<string | null>;
  createCardEntity?(card: object): Promise<EntityResult>;
  sendCardEntity?(chatId: string, cardId: string, uuid: string): Promise<SendResult>;
  updateCardEntity?(cardId: string, card: object, sequence: number): Promise<CardkitResult>;
  streamCardContent?(cardId: string, elementId: string, content: string, sequence: number): Promise<CardkitResult>;
  setCardStreaming?(cardId: string, settings: object, sequence: number): Promise<CardkitResult>;
}

type StreamRequest = Exclude<StreamOp, { kind: "none" | "wait" }>;

export type NoteSender = (
  chatId: string, card: object, uuid: string, signal: AbortSignal, isActive: () => boolean,
  beforePost: () => boolean,
) => Promise<SendResult>;

// G3: a transfer receipt is not a job status card, but it uses the same Feishu channel
// and the shared call budget as the status lane. The final guard runs synchronously
// after the rate-limit wait and immediately before the SDK call.
export function createNoteSender(channel: StatusChannel, limiter?: RateLimiter): NoteSender {
  return async (chatId, card, uuid, signal, isActive, beforePost) => {
    if (limiter) await limiter.waitForSlot(signal, isActive);
    if (!isActive() || signal.aborted || !beforePost()) throw new UserFacingError("STOPPED");
    if (limiter) limiter.record();
    return channel.sendCard(chatId, card, uuid, { silent: true });
  };
}

// Process-wide thinking panel disable state shared by single-app and role status lanes.
let processPanelsDisabled = false;
let processPanelFallbackLogged = false;

export function resetPanelFallbackForTest(): void {
  processPanelsDisabled = false;
  processPanelFallbackLogged = false;
}
