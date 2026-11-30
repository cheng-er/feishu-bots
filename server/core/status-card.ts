import type { Binding, CardView, Job, PluginState, StatusCard } from "../../shared/state.ts";
import { escapeMarkdown, fillTemplate } from "../../shared/card-kit.ts";
import type { AgentProgress, CardAction, ProgressStep, SendResult } from "./types.ts";
import { backoff } from "./backoff.ts";

const FINAL_KINDS = new Set<CardView["kind"]>(["done", "stopped", "cancelled", "failed"]);
const ACTIVE_KINDS = new Set<CardView["kind"]>(["thinking", "tool", "writing", "waiting"]);

function isFinal(kind: CardView["kind"]): boolean {
  return FINAL_KINDS.has(kind);
}

function isActive(kind: CardView["kind"]): boolean {
  return ACTIVE_KINDS.has(kind);
}

export function desiredView(job: Job, ctx: { ahead: boolean; progress: AgentProgress | null; now: string }): CardView {
  // G2b: a confirmed stop is terminal and wins over any earlier shown view.
  if (job.stoppedAt !== undefined) return { kind: "cancelled", endedAt: job.stoppedAt };
  const shown = job.card?.shown ?? null;
  if (shown !== null && isFinal(shown.kind)) return shown;
  if (job.reply !== null) {
    if (job.reply.state === "sent") {
      const kind = job.reply.outcome === "interrupted" ? "stopped" : job.reply.outcome === "error" ? "failed" : "done";
      return { kind, endedAt: ctx.now };
    }
    if (job.reply.state === "failed") return { kind: "failed", endedAt: ctx.now };
    if (shown !== null && isActive(shown.kind)) return shown;
    return { kind: "thinking", endedAt: null };
  }
  if (ctx.ahead) return { kind: "queued", endedAt: null };
  if (job.dispatch === "pending" || job.dispatch === "sending") return { kind: "thinking", endedAt: null };
  if (ctx.progress === null) {
    if (shown !== null && isActive(shown.kind)) return shown;
    return { kind: "thinking", endedAt: null };
  }
  if (!ctx.progress.turnFound) return { kind: "thinking", endedAt: null };
  if (ctx.progress.waiting) return { kind: "waiting", endedAt: null };
  return { kind: ctx.progress.phase, endedAt: null };
}

export type StatusCardTexts = Record<"cardQueued" | "cardQueuedDetail" | "cardWorking" | "cardThinking" |
  "cardTool" | "cardWriting" | "cardWaiting" | "cardWaitingDetail" | "cardDone" | "cardStopped" |
  "cardCancelled" | "cardCancelledDetail" | "cardStopUncertain" | "cardStopUncertainDetail" |
  "cardFailed" | "cardStop" | "cardUpdatedAt" |
  "cardStepsTitle" | "cardStepsTitleOne" | "cardStepsEarlier" | "cardStepsEarlierOne" |
  "cardStepSep" | "cardStepRead" | "cardStepSearch" | "cardStepShell" | "cardStepEdit" |
  "cardStepBrowse" | "cardStepTool", string> & { cardDoneDetail?: string };

export const STEP_LINE_MAX_CHARS = 80;
export const STEPS_MAX_VISIBLE = 30;
export const STATUS_CARD_MAX_BYTES = 12288;

const encoder = new TextEncoder();

function cleanSingleLine(value: string): string {
  return value.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\s]+/g, " ").trim();
}

function clampStepLine(raw: string): string {
  const single = cleanSingleLine(raw);
  const chars = [...single];
  return chars.length > STEP_LINE_MAX_CHARS ? chars.slice(0, STEP_LINE_MAX_CHARS - 1).join("") + "…" : single;
}

/** Pure formatter turning one progress step into a single escaped markdown line. */
export function formatProgressStep(step: ProgressStep, texts: StatusCardTexts): string {
  if (step.kind === "text") {
    return escapeMarkdown(clampStepLine(step.text));
  }
  const label = step.action === "read" ? texts.cardStepRead
    : step.action === "search" ? texts.cardStepSearch
    : step.action === "shell" ? texts.cardStepShell
    : step.action === "edit" ? texts.cardStepEdit
    : step.action === "browse" ? texts.cardStepBrowse
    : texts.cardStepTool;
  const rawTarget = step.action === "other" ? step.name : (step.target ?? "");
  const cleanTarget = cleanSingleLine(rawTarget);
  const raw = cleanTarget ? label + texts.cardStepSep + cleanTarget : label;
  return escapeMarkdown(clampStepLine(raw));
}

function makeStepsPanel(formatted: readonly string[], visibleCount: number, texts: StatusCardTexts): object {
  const total = formatted.length;
  const dropped = total - visibleCount;
  const lines: string[] = [];
  if (dropped > 0) {
    lines.push(dropped === 1 ? texts.cardStepsEarlierOne : fillTemplate(texts.cardStepsEarlier, { count: dropped }));
  }
  for (let i = dropped; i < total; i++) {
    lines.push((i + 1) + ". " + formatted[i]);
  }
  const title = total === 1 ? texts.cardStepsTitleOne : fillTemplate(texts.cardStepsTitle, { count: total });
  return {
    tag: "collapsible_panel",
    element_id: "steps",
    expanded: false,
    background_color: "grey-50",
    header: {
      title: { tag: "markdown", content: "<font color='grey'>" + title + "</font>", text_size: "notation" },
      vertical_align: "center",
      icon: { tag: "standard_icon", token: "down-small-ccm_outlined", color: "grey", size: "16px 16px" },
      icon_position: "follow_text",
      icon_expanded_angle: -180,
    },
    border: { color: "grey", corner_radius: "6px" },
    vertical_spacing: "4px",
    padding: "6px 8px 6px 8px",
    elements: [
      { tag: "markdown", text_size: "notation", content: "<font color='grey'>" + lines.join("\n") + "</font>" },
    ],
  };
}

function attachStepsPanel(
  buildCard: (panel: object | null) => object,
  steps: readonly ProgressStep[] | null | undefined,
  texts: StatusCardTexts,
  maxBytes: number,
): object {
  if (!steps || steps.length === 0) return buildCard(null);
  const formatted = steps.map(step => formatProgressStep(step, texts)).filter(line => line.length > 0);
  if (formatted.length === 0) return buildCard(null);
  let visible = Math.min(formatted.length, STEPS_MAX_VISIBLE);
  while (visible > 0) {
    const candidate = buildCard(makeStepsPanel(formatted, visible, texts));
    if (encoder.encode(JSON.stringify(candidate)).length <= maxBytes) return candidate;
    visible -= 1;
  }
  return buildCard(null);
}

// G2c: a successfully delivered normal reply must collapse the streamed preview once.
export function shouldCollapsePreview(job: Job): boolean {
  return job.stoppedAt === undefined &&
    job.previewCollapseState !== "abandoned" &&
    job.previewCollapsed !== true &&
    job.reply !== null && job.reply.state === "sent" && job.reply.outcome === "reply" &&
    job.card !== null && job.card.cardId !== null && job.card.messageId !== null;
}

// G2c: failed delivery and stopped/interrupted turns keep what the user already saw.
export function keepsPreview(job: Job, view: CardView): boolean {
  if (view.kind === "stopped" || view.kind === "cancelled") return true;
  return view.kind === "failed" && job.reply?.state !== "sent";
}

export function finalStatusText(view: CardView, texts: StatusCardTexts, timeZone?: string): string {
  const label = view.kind === "done" ? texts.cardDone
    : view.kind === "stopped" ? texts.cardStopped
    : view.kind === "cancelled" ? texts.cardCancelled
    : texts.cardFailed;
  const time = view.endedAt !== null ? " <font color='grey'>" + cardTime(view.endedAt, timeZone) + "</font>" : "";
  const detailText = view.kind === "cancelled" ? texts.cardCancelledDetail : view.kind === "done" ? texts.cardDoneDetail : undefined;
  const detail = detailText ? "\n<font color='grey'>" + detailText + "</font>" : "";
  return "**" + label + "**" + time + detail;
}

export function cardTime(iso: string, timeZone?: string): string {
  const time = Date.parse(iso);
  if (!Number.isFinite(time)) throw new Error("INVALID_TIME");
  return new Intl.DateTimeFormat("en-GB", { timeZone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(time);
}

export function badgeFor(kind: CardView["kind"]): "done" | "stopped" | "error" | null {
  if (kind === "done") return "done";
  if (kind === "stopped" || kind === "cancelled") return "stopped";
  if (kind === "failed") return "error";
  return null;
}

function plain(content: string): object {
  return { tag: "div", text: { tag: "plain_text", content, text_size: "notation", text_color: "grey" } };
}

// 终态图标用飞书标准图标（不依赖上传图片）：完成绿、中断橙、停止灰、出错红。
const FINAL_ICONS = { done: ["succeed_filled", "green"], stopped: ["warning_filled", "orange"],
  cancelled: ["pause_filled", "grey"], failed: ["error_filled", "red"] } as const;

function img(imgKey: string, alt: string): object {
  return { tag: "img", img_key: imgKey, alt: { tag: "plain_text", content: alt }, size: "28px 28px",
    scale_type: "crop_center", transparent: true, preview: false };
}

// 进行中只显示一个阶段标签；排队和等你确认后面再跟一句灰字。
function activeParts(kind: CardView["kind"], texts: StatusCardTexts): { label: string; detail: string; color: string } {
  if (kind === "queued") return { label: texts.cardQueued, detail: texts.cardQueuedDetail, color: "neutral" };
  if (kind === "thinking") return { label: texts.cardThinking, detail: "", color: "blue" };
  if (kind === "tool") return { label: texts.cardTool, detail: "", color: "blue" };
  if (kind === "writing") return { label: texts.cardWriting, detail: "", color: "blue" };
  return { label: texts.cardWaiting, detail: texts.cardWaitingDetail, color: "orange" };
}

function activeLine(kind: CardView["kind"], texts: StatusCardTexts, updatedAt?: string | null, timeZone?: string): string {
  const { label, detail, color } = activeParts(kind, texts);
  const base = "<text_tag color='" + color + "'>" + label + "</text_tag>" + (detail ? " <font color='grey'>" + detail + "</font>" : "");
  if (typeof updatedAt !== "string" || updatedAt.length === 0) return base;
  const updated = fillTemplate(texts.cardUpdatedAt, { time: cardTime(updatedAt, timeZone) });
  return base + "\n<font color='grey'>" + updated + "</font>";
}

function stopButton(jobId: string, label: string): object {
  return {
    tag: "button",
    text: { tag: "plain_text", content: label },
    type: "default",
    behaviors: [{ type: "callback", value: { action: "stop_job", jobId } }],
    size: "small",
    icon: { tag: "standard_icon", token: "pause_filled" },
  };
}

export function renderStatusCard(view: CardView, opts: { texts: StatusCardTexts; timeZone?: string;
  spinnerKey?: string | null; entity?: boolean; body?: string | null;
  keepBody?: boolean; jobId?: string | null; steps?: readonly ProgressStep[] | null; maxBytes?: number;
  updatedAt?: string | null; stopUncertainAt?: string | null }): object {
  const config = { update_multi: true, width_mode: "compact" };
  const entity = opts.entity === true;
  const maxBytes = opts.maxBytes ?? STATUS_CARD_MAX_BYTES;
  if (!isFinal(view.kind)) {
    if (typeof opts.stopUncertainAt === "string" && opts.stopUncertainAt.length > 0) {
      const headerRow = { tag: "column_set", flex_mode: "none",
        horizontal_spacing: "8px", columns: [
          { tag: "column", width: "weighted", weight: 1, vertical_align: "center", elements: [
            { tag: "markdown", icon: { tag: "standard_icon", token: "warning_filled", color: "orange" },
              content: "**" + opts.texts.cardStopUncertain + "**" }] },
          { tag: "column", width: "auto", vertical_align: "center", elements: [plain(cardTime(opts.stopUncertainAt, opts.timeZone))] },
        ] };
      const detailEl = plain(opts.texts.cardStopUncertainDetail);
      const bodyEl = entity && typeof opts.body === "string" && opts.body.trim() !== "" ? bodyMarkdown(opts.body) : null;
      return attachStepsPanel(
        panel => ({
          schema: "2.0",
          config,
          body: { padding: "8px 12px 8px 12px", elements: [headerRow, detailEl, ...(panel ? [panel] : []), ...(bodyEl ? [bodyEl] : [])] },
        }),
        opts.steps,
        opts.texts,
        maxBytes,
      );
    }
    const tag: { tag: string; text_size: string; content: string; element_id?: string } = { tag: "markdown", text_size: "notation",
      content: activeLine(view.kind, opts.texts, opts.updatedAt, opts.timeZone) };
    if (entity) tag.element_id = "st";
    const spinnerKey = opts.spinnerKey ?? "";
    const hasSpinner = spinnerKey !== "" && view.kind !== "queued";
    const jobId = typeof opts.jobId === "string" && opts.jobId.length > 0 ? opts.jobId : null;
    const top: object = jobId !== null
      ? {
        tag: "column_set",
        flex_mode: "none",
        horizontal_spacing: "8px",
        columns: [
          {
            tag: "column",
            width: "weighted",
            weight: 1,
            vertical_align: "center",
            elements: hasSpinner ? [img(spinnerKey, opts.texts.cardWorking), tag] : [tag],
          },
          { tag: "column", width: "auto", vertical_align: "center", elements: [stopButton(jobId, opts.texts.cardStop)] },
        ],
      }
      : hasSpinner
      ? {
        tag: "column_set",
        flex_mode: "none",
        horizontal_spacing: "4px",
        columns: [
          { tag: "column", width: "28px", vertical_align: "center", elements: [img(spinnerKey, opts.texts.cardWorking)] },
          { tag: "column", width: "weighted", weight: 1, vertical_align: "center", elements: [tag] },
        ],
      }
      : tag;
    const bodyEl = entity && typeof opts.body === "string" && opts.body.trim() !== "" ? bodyMarkdown(opts.body) : null;
    return attachStepsPanel(
      panel => ({ schema: "2.0", config, body: { elements: [top, ...(panel ? [panel] : []), ...(bodyEl ? [bodyEl] : [])] } }),
      opts.steps,
      opts.texts,
      maxBytes,
    );
  }
  if (view.endedAt === null) throw new Error("INVALID_VIEW");
  const label = view.kind === "done" ? opts.texts.cardDone
    : view.kind === "stopped" ? opts.texts.cardStopped
    : view.kind === "cancelled" ? opts.texts.cardCancelled
    : opts.texts.cardFailed;
  const [token, color] = FINAL_ICONS[view.kind as keyof typeof FINAL_ICONS];
  const headerRow = { tag: "column_set", flex_mode: "none",
    horizontal_spacing: "8px", columns: [
      { tag: "column", width: "weighted", weight: 1, vertical_align: "center", elements: [
        { tag: "markdown", icon: { tag: "standard_icon", token, color }, content: "**" + label + "**" }] },
      { tag: "column", width: "auto", vertical_align: "center", elements: [plain(cardTime(view.endedAt, opts.timeZone))] },
    ] };
  const detailText = view.kind === "cancelled" ? opts.texts.cardCancelledDetail : view.kind === "done" ? opts.texts.cardDoneDetail : undefined;
  const detailEl = detailText ? plain(detailText) : null;
  const bodyEl = entity && (view.kind === "stopped" || view.kind === "cancelled" ||
      (view.kind === "failed" && opts.keepBody === true)) &&
      typeof opts.body === "string" && opts.body.trim() !== ""
    ? bodyMarkdown(opts.body)
    : null;
  return attachStepsPanel(
    panel => ({
      schema: "2.0",
      config,
      body: { padding: "8px 12px 8px 12px", elements: [headerRow, ...(detailEl ? [detailEl] : []), ...(panel ? [panel] : []), ...(bodyEl ? [bodyEl] : [])] },
    }),
    opts.steps,
    opts.texts,
    maxBytes,
  );
}

function bodyMarkdown(content: string): object {
  return { tag: "markdown", element_id: "body", text_size: "normal", content };
}

export function renderStatusLine(view: CardView, texts: StatusCardTexts, updatedAt?: string | null, timeZone?: string): string {
  if (isFinal(view.kind)) throw new Error("INVALID_VIEW");
  return activeLine(view.kind, texts, updatedAt, timeZone);
}

export function streamSettings(on: boolean, texts: StatusCardTexts): object {
  if (!on) return { config: { streaming_mode: false } };
  return { config: { streaming_mode: true, summary: { content: texts.cardWorking },
    streaming_config: { print_frequency_ms: { default: 50 }, print_step: { default: 2 }, print_strategy: "fast" } } };
}

export function statusCardUuid(jobId: string): string {
  const key = "st:" + jobId;
  if (key.length <= 50) return key;
  let hash = 0xcbf29ce484222325n;
  for (const byte of new TextEncoder().encode(key)) {
    hash = BigInt.asUintN(64, (hash ^ BigInt(byte)) * 0x100000001b3n);
  }
  return "fs-" + hash.toString(16).padStart(16, "0");
}

export const CARD_GAP_MS = 2000;
export const CARD_CREATE_WINDOW_MS = 3_600_000;
export const CARD_MAX_FAILURES = 3;
export const CARD_COOLDOWN_MS = 60_000;
export const CARD_RATE_LIMIT_MIN_MS = 5000;

export type CardStep = { kind: "none" } | { kind: "create" } | { kind: "patch" } | { kind: "abandon" } | { kind: "wait"; at: string };

function timestamp(now: string): number {
  const time = Date.parse(now);
  if (!Number.isFinite(time)) throw new Error("INVALID_TIME");
  return time;
}

function at(time: number, delta: number): string {
  return new Date(time + delta).toISOString();
}

function sameView(a: CardView | null, b: CardView | null): boolean {
  if (a === null || b === null) return a === b;
  return a.kind === b.kind && a.endedAt === b.endedAt;
}

export function newStatusCard(now: string): StatusCard {
  return { messageId: null, shown: null, attempts: 0, nextAt: now, closed: false, cardId: null };
}

export function nextCardStep(job: Job, view: CardView, now: string): CardStep {
  const time = timestamp(now);
  if (job.card !== null && job.card.closed) return { kind: "none" };
  if ((job.card === null || job.card.messageId === null) &&
      time - timestamp(job.createdAt) > CARD_CREATE_WINDOW_MS) return { kind: "abandon" };
  if (job.card !== null && time < timestamp(job.card.nextAt)) return { kind: "wait", at: job.card.nextAt };
  if (job.card === null || job.card.messageId === null) return { kind: "create" };
  if (sameView(job.card.shown, view)) return { kind: "none" };
  return { kind: "patch" };
}

export function applyCardStep(card: StatusCard | null, step: "create" | "patch" | "abandon",
  result: SendResult | null, view: CardView, now: string): StatusCard {
  const time = timestamp(now);
  const base = card ?? newStatusCard(now);
  if (step === "abandon") return { ...base, closed: true };
  if (result === null) throw new Error("ILLEGAL_STEP");
  if (result.kind === "sent") {
    const next: StatusCard = { ...base, shown: view, attempts: 0, nextAt: at(time, CARD_GAP_MS) };
    if (step === "create") next.messageId = result.messageId;
    if (isFinal(view.kind)) next.closed = true;
    return next;
  }
  if (result.kind === "rate_limited") {
    const raw = result.retryAfterMs ?? 0;
    const hint = Number.isFinite(raw) || raw === Infinity ? raw : 0;
    return { ...base, nextAt: at(time, Math.min(3_600_000, Math.max(hint, CARD_RATE_LIMIT_MIN_MS))) };
  }
  const attempts = Math.min(10, base.attempts + 1);
  let closed = base.closed;
  let nextAttempts = attempts;
  let nextAt = at(time, backoff(base.attempts));
  if (attempts >= CARD_MAX_FAILURES) {
    if (step === "create" || isFinal(view.kind)) {
      closed = true;
    } else {
      nextAttempts = 0;
      nextAt = at(time, CARD_COOLDOWN_MS);
    }
  }
  return { ...base, attempts: nextAttempts, nextAt, closed };
}

export type StopCardActionVerdict =
  | { kind: "ignore" }
  | { kind: "ended" }
  | { kind: "forbidden" }
  | { kind: "accept"; job: Job; binding: Binding };

export function jobMatchesBinding(job: Job, binding: Binding, generation?: string | null): boolean {
  if (job.chatId !== binding.chatId || job.agentId !== binding.agentId) return false;
  if (job.ownerOpenId !== undefined && job.ownerOpenId !== binding.ownerOpenId) return false;
  const expectedBoundAt = generation !== undefined ? generation : binding.boundAt;
  if (job.boundAt !== undefined) {
    return expectedBoundAt !== null && job.boundAt !== null && job.boundAt === expectedBoundAt;
  }
  const boundTime = Date.parse(binding.boundAt);
  const createdTime = Date.parse(job.createdAt);
  return Number.isFinite(boundTime) && Number.isFinite(createdTime) && createdTime >= boundTime;
}

export function judgeStopCardAction(state: PluginState, action: CardAction): StopCardActionVerdict {
  const value = action.value;
  if (typeof value !== "object" || value === null) return { kind: "ignore" };
  const fields = value as Record<string, unknown>;
  if (fields.action !== "stop_job") return { kind: "ignore" };
  const jobId = fields.jobId;
  if (typeof jobId !== "string" || jobId.length === 0) return { kind: "ended" };
  const job = state.jobs.find(item => item.id === jobId);
  if (job === undefined) return { kind: "ended" };
  if (job.chatId !== action.chatId || job.card === null || job.card.messageId === null ||
      job.card.messageId !== action.messageId) return { kind: "ended" };
  const binding = state.bindings.find(item => item.chatId === job.chatId);
  if (binding === undefined) {
    return job.ownerOpenId !== undefined && job.ownerOpenId !== action.operatorOpenId
      ? { kind: "forbidden" }
      : { kind: "ended" };
  }
  if (!jobMatchesBinding(job, binding)) return { kind: "ended" };
  if (binding.ownerOpenId !== action.operatorOpenId) return { kind: "forbidden" };
  if (job.stoppedAt !== undefined || job.supersededBy !== undefined || job.turnEnded !== undefined ||
      job.dispatch === "failed" || job.card.closed ||
      (job.card.shown !== null && isFinal(job.card.shown.kind)) ||
      (job.reply !== null && job.reply.state !== "pending")) {
    return { kind: "ended" };
  }
  return { kind: "accept", job, binding };
}
