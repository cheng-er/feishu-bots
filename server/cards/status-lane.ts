import * as core from "../core/index.ts";
import type { ErrorCode } from "../core/errors.ts";
import type { AgentProgress, SendResult } from "../core/types.ts";
import type { FeishuChannel } from "../channel/feishu/feishu-channel.ts";
import { logDiagnostic } from "../diag/log.ts";
import { wait, type TimerClock } from "../paseo/deadline.ts";
import type { StateStore } from "../store/state-store.ts";
import type { CardView, Job, StatusCard } from "../../shared/state.ts";
import { createStatusImages } from "./status-images.ts";

const RATE_WINDOW_MS = 1000;
const RATE_MAX_CALLS = 5;
const DIAG_COOLDOWN_MS = 300_000;
const FINAL_KINDS = new Set<CardView["kind"]>(["done", "stopped", "failed"]);

function isFinal(kind: CardView["kind"]): boolean {
  return FINAL_KINDS.has(kind);
}

function sameView(a: CardView | null, b: CardView | null): boolean {
  if (a === null || b === null) return a === b;
  return a.kind === b.kind && a.endedAt === b.endedAt;
}

export interface StatusLaneDeps {
  store: StateStore;
  channel: Pick<FeishuChannel, "sendCard" | "patchCard" | "uploadImage">;
  clock: TimerClock & { now(): string };
  texts: () => core.StatusCardTexts;
  progressOf: (jobId: string) => AgentProgress | null;
  isActive: () => boolean;
  timeZone?: string;
}

interface JobContext {
  job: Job;
  now: string;
  view: CardView;
}

/** Independent serial lane that creates and patches best-effort Feishu status cards. */
export function createStatusLane(deps: StatusLaneDeps) {
  const queue = new Set<string>();
  const waitTimers = new Map<string, unknown>();
  const callTimes: number[] = [];
  const lastDiag = new Map<string, number>();
  const laneAbort = new AbortController();
  let stopped = false;
  let kickTimer: unknown | undefined;
  let running: Promise<void> | undefined;

  function active(): boolean {
    return !stopped && deps.isActive();
  }

  function nowMs(): number {
    return Date.parse(deps.clock.now());
  }

  function reportDiag(code: ErrorCode, operation: string) {
    const time = nowMs();
    if (time - (lastDiag.get(operation) ?? -Infinity) >= DIAG_COOLDOWN_MS) {
      lastDiag.set(operation, time);
      logDiagnostic(code, { operation });
    }
  }

  function reportSendFailure(result: SendResult, operation: "statusCard.create" | "statusCard.patch") {
    if (result.kind === "rate_limited") reportDiag("FEISHU_RATE_LIMIT", operation);
    else if (result.kind === "rejected") reportDiag("FEISHU_REJECTED", operation);
    else if (result.kind === "unknown") reportDiag("FEISHU_UNAVAILABLE", operation);
  }

  async function waitForSlot(): Promise<void> {
    for (;;) {
      if (!active()) return;
      const time = nowMs();
      while (callTimes.length > 0 && time - callTimes[0] >= RATE_WINDOW_MS) {
        callTimes.shift();
      }
      if (callTimes.length < RATE_MAX_CALLS) return;
      const delay = Math.max(1, callTimes[0] + RATE_WINDOW_MS - time);
      await wait(delay, laneAbort.signal, deps.clock);
    }
  }

  function recordCall() {
    callTimes.push(nowMs());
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
    const forAgent = core.resumable(snapshot)
      .filter(j => j.agentId === job.agentId)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    const idx = forAgent.findIndex(j => j.id === job.id);
    const ahead = idx > 0;
    const progress = deps.progressOf(jobId);
    const now = deps.clock.now();
    const view = core.desiredView(job, { ahead, progress, now });
    return { job, now, view };
  }

  async function writeCard(jobId: string, card: StatusCard): Promise<boolean> {
    if (!active()) return false;
    if (!deps.store.get().jobs.some(j => j.id === jobId)) return false;
    let written = false;
    await deps.store.update(draft => {
      if (!active()) return;
      const target = draft.jobs.find(j => j.id === jobId);
      if (!target) return;
      // Replace only the card field so concurrent worker reply updates are preserved.
      target.card = card;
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

  function decideStep(ctx: JobContext): core.CardStep {
    const rawStep = core.nextCardStep(ctx.job, ctx.view, ctx.now);
    const uncreated = ctx.job.card === null || ctx.job.card.messageId === null;
    return isFinal(ctx.view.kind) && (rawStep.kind === "create" || (rawStep.kind === "wait" && uncreated))
      ? { kind: "abandon" as const }
      : rawStep;
  }

  type RecheckResult = { ok: true; ctx: JobContext } | { ok: false; abandon?: JobContext };

  function recheckSync(jobId: string, expected: "create" | "patch"): RecheckResult {
    if (!active()) return { ok: false };
    const latest = readContext(jobId);
    if (!latest || !active()) return { ok: false };
    const step = decideStep(latest);
    if (step.kind === expected) return { ok: true, ctx: latest };
    if (step.kind === "abandon") return { ok: false, abandon: latest };
    if (step.kind === "wait") scheduleWait(jobId, step.at, latest.now);
    return { ok: false };
  }

  async function abandonChecked(jobId: string, check: { abandon?: JobContext }): Promise<void> {
    if (check.abandon) {
      await writeCard(jobId, core.applyCardStep(check.abandon.job.card, "abandon", null, check.abandon.view, check.abandon.now));
    }
  }

  async function runCreate(jobId: string, initialCtx: JobContext): Promise<void> {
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

    // Stay synchronous from the final active/context/step check into the channel call.
    const latest = check.ctx;
    const payload = core.renderStatusCard(latest.view, {
      texts: deps.texts(),
      timeZone: deps.timeZone,
      spinnerKey: latest.view.kind === "queued" ? null : spinnerKey,
    });
    recordCall();
    const result = await deps.channel.sendCard(latest.job.chatId, payload, core.statusCardUuid(latest.job.id), { silent: true });
    if (!active()) return;
    if (result.kind !== "sent") reportSendFailure(result, "statusCard.create");

    const nextCard = core.applyCardStep(latest.job.card, "create", result, latest.view, deps.clock.now());
    const wrote = await writeCard(jobId, nextCard);
    if (!wrote || !active() || nextCard.closed) return;
    const post = readContext(jobId);
    if (post && !sameView(nextCard.shown, post.view)) kick(jobId);
  }

  async function runPatch(jobId: string, initialCtx: JobContext): Promise<void> {
    let spinnerKey: string | null = null;
    let badgeKey: string | null = null;
    let badgeKind = core.badgeFor(initialCtx.view.kind);
    let fetchedSpinner = false;
    if (badgeKind) {
      badgeKey = await images.badge(badgeKind);
    } else if (initialCtx.view.kind !== "queued") {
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

    const latestBadge = core.badgeFor(check.ctx.view.kind);
    const needsBadge = latestBadge !== null && latestBadge !== badgeKind;
    const needsSpinner = latestBadge === null && check.ctx.view.kind !== "queued" && !fetchedSpinner;
    if (needsBadge || needsSpinner) {
      if (latestBadge) {
        badgeKind = latestBadge;
        badgeKey = await images.badge(latestBadge);
      } else {
        fetchedSpinner = true;
        spinnerKey = await images.spinner();
      }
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
    const finalBadge = core.badgeFor(latest.view.kind);
    const payload = core.renderStatusCard(latest.view, {
      texts: deps.texts(),
      timeZone: deps.timeZone,
      spinnerKey: finalBadge || latest.view.kind === "queued" ? null : spinnerKey,
      badgeKey: finalBadge ? badgeKey : null,
    });
    recordCall();
    const result = await deps.channel.patchCard(latest.job.card!.messageId!, payload);
    if (!active()) return;
    if (result.kind !== "sent") reportSendFailure(result, "statusCard.patch");

    const nextCard = core.applyCardStep(latest.job.card, "patch", result, latest.view, deps.clock.now());
    const wrote = await writeCard(jobId, nextCard);
    if (!wrote || !active() || nextCard.closed) return;
    const post = readContext(jobId);
    if (post && !sameView(nextCard.shown, post.view)) kick(jobId);
  }

  async function processJob(jobId: string): Promise<void> {
    clearWait(jobId);
    if (!active()) return;
    const ctx = readContext(jobId);
    if (!ctx) return;
    const step = decideStep(ctx);

    if (step.kind === "none") return;
    if (step.kind === "wait") {
      scheduleWait(jobId, step.at, ctx.now);
      return;
    }
    if (step.kind === "abandon") {
      await writeCard(jobId, core.applyCardStep(ctx.job.card, "abandon", null, ctx.view, ctx.now));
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
    callTimes.length = 0;
    lastDiag.clear();
    images.clear();
    return running ?? Promise.resolve();
  }

  return { kick, stop };
}
