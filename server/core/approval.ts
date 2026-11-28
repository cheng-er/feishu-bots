import type { Approval, ApprovalChoice, Job, PluginState } from "../../shared/state.ts";
import type { AgentProgress, CardAction, PermissionRequest, RespondResult, SendResult } from "./types.ts";
import { backoff } from "./backoff.ts";
import { buttonRow, escapeMarkdown, header, note, text } from "../../shared/card-kit.ts";

export const APPROVAL_MAX_FAILURES = 3;
export const APPROVAL_RATE_LIMIT_MIN_MS = 5000;
export const APPROVAL_TITLE_MAX = 200;
export const APPROVAL_BODY_MAX = 1500;

const RATE_LIMIT_MAX_MS = 3_600_000;
const CHOICE_LABEL_MAX = 100;
const ACTION_ID_MAX = 60;
const CHOICE_LIMIT = 4;
const HEX32 = /^[0-9a-f]{32}$/;

export type ApprovalTexts = Record<"approvalAllow" | "approvalDeny" | "approvalAllowed" | "approvalDenied" |
  "approvalChosen" | "approvalAnswering" | "approvalElsewhere" | "approvalAnswerInPaseo" | "approvalRetry" |
  "approvalForbidden" | "approvalStale" | "approvalTitleTool" | "approvalTitlePlan" |
  "approvalTitleQuestion", string>;

export type ActionVerdict =
  | { kind: "ignore" } | { kind: "stale" } | { kind: "forbidden" }
  | { kind: "settled"; approval: Approval }
  | { kind: "accept"; approval: Approval; choice: ApprovalChoice };

function clip(text: string, max: number): string {
  if (text.length <= max) return text;
  let cut = text.slice(0, max - 1);
  const last = cut.length > 0 ? cut.charCodeAt(cut.length - 1) : 0;
  if (last >= 0xd800 && last <= 0xdbff) cut = cut.slice(0, -1);
  return cut + "…";
}

function toolChoices(texts: ApprovalTexts): ApprovalChoice[] {
  return [
    { id: "allow", label: texts.approvalAllow, reply: { behavior: "allow" } },
    { id: "deny", label: texts.approvalDeny, reply: { behavior: "deny", message: "Denied in Feishu" } },
  ];
}

export function approvalChoices(request: PermissionRequest, texts: ApprovalTexts): ApprovalChoice[] {
  if (request.kind === "plan") {
    const actions = request.actions.filter(action => action.id.length <= ACTION_ID_MAX).slice(0, CHOICE_LIMIT);
    if (actions.length === 0) return toolChoices(texts);
    return actions.map(action => ({
      id: "act:" + action.id,
      label: clip(action.label || action.id, CHOICE_LABEL_MAX),
      reply: { behavior: action.behavior, selectedActionId: action.id },
    }));
  }
  if (request.kind === "question") {
    if (request.questions.length !== 1) return [];
    const question = request.questions[0];
    if (question.multiSelect) return [];
    if (question.options.length < 1 || question.options.length > 5) return [];
    const key = question.header !== null && question.header !== "" ? question.header : question.question;
    return question.options.map((option, index) => ({
      id: "opt:" + index,
      label: clip(option || String(index + 1), CHOICE_LABEL_MAX),
      reply: { behavior: "allow", updatedInput: { answers: { [key]: option } } },
    }));
  }
  return toolChoices(texts);
}

function defaultTitle(kind: Approval["kind"], texts: ApprovalTexts): string {
  if (kind === "plan") return texts.approvalTitlePlan;
  if (kind === "question") return texts.approvalTitleQuestion;
  return texts.approvalTitleTool;
}

function pickTitle(request: PermissionRequest, texts: ApprovalTexts): { title: string; fromQuestion: boolean } {
  const firstQuestion = request.kind === "question" && request.questions.length > 0 ? request.questions[0].question : "";
  const candidates: { text: string; fromQuestion: boolean }[] = [
    { text: request.title ?? "", fromQuestion: false },
    { text: firstQuestion, fromQuestion: true },
    { text: request.name, fromQuestion: false },
    { text: defaultTitle(request.kind, texts), fromQuestion: false },
  ];
  for (const candidate of candidates) {
    if (candidate.text !== "") return { title: clip(candidate.text, APPROVAL_TITLE_MAX), fromQuestion: candidate.fromQuestion };
  }
  return { title: "", fromQuestion: false };
}

function questionBody(request: PermissionRequest, titleFromQuestion: boolean): string {
  if (request.questions.length === 0) return "";
  const blocks: string[] = [];
  request.questions.forEach((question, index) => {
    const lines: string[] = [];
    const skipQuestion = titleFromQuestion && index === 0 && request.questions.length === 1;
    if (!skipQuestion) lines.push(question.question);
    for (const option of question.options) lines.push("- " + option);
    if (lines.length > 0) blocks.push(lines.join("\n"));
  });
  if (blocks.length === 0) return request.description ?? "";
  return blocks.join("\n\n");
}

function requestBody(request: PermissionRequest, titleFromQuestion: boolean): string {
  if (request.kind === "plan") return clip(request.planText ?? request.description ?? "", APPROVAL_BODY_MAX);
  if (request.kind === "question") return clip(questionBody(request, titleFromQuestion), APPROVAL_BODY_MAX);
  return clip(request.description ?? request.detail ?? "", APPROVAL_BODY_MAX);
}

export function newApproval(job: Job, request: PermissionRequest, texts: ApprovalTexts, now: string,
  random: () => string): Approval {
  const first = random();
  const second = random();
  if (!HEX32.test(first) || !HEX32.test(second)) throw new Error("INVALID_RANDOM");
  const picked = pickTitle(request, texts);
  return {
    id: "ap_" + first.slice(0, 24),
    jobId: job.id,
    chatId: job.chatId,
    agentId: job.agentId,
    requestId: request.requestId,
    kind: request.kind,
    title: picked.title,
    body: requestBody(request, picked.fromQuestion),
    choices: approvalChoices(request, texts),
    nonce: second,
    state: "sending",
    chosen: null,
    note: null,
    messageId: null,
    attempts: 0,
    nextAt: now,
    createdAt: now,
  };
}

function buttonType(choice: ApprovalChoice): string {
  const behavior = typeof choice.reply.behavior === "string" ? choice.reply.behavior : "";
  if (behavior === "deny") return "danger";
  if (choice.id === "allow" || (choice.id.startsWith("act:") && behavior === "allow")) return "primary_filled";
  return "default";
}

function button(approval: Approval, choice: ApprovalChoice, disabled: boolean): object {
  const text = { tag: "plain_text", content: choice.label };
  if (disabled) return { tag: "button", text, type: buttonType(choice), disabled: true };
  return { tag: "button", text, type: buttonType(choice),
    behaviors: [{ type: "callback", value: { fb: 1, a: approval.id, n: approval.nonce, c: choice.id } }] };
}

// 两个选项时等宽横排；更多选项时自动换行排布。
function buttonGroup(approval: Approval, disabled: boolean): object {
  const buttons = approval.choices.map(choice => button(approval, choice, disabled));
  if (buttons.length === 2) return buttonRow(...buttons);
  return { tag: "column_set", flex_mode: "flow", horizontal_spacing: "8px",
    columns: buttons.map(item => ({ tag: "column", width: "auto", elements: [item] })) };
}

function kindTitle(approval: Approval, texts: ApprovalTexts): string {
  return approval.kind === "plan" ? texts.approvalTitlePlan
    : approval.kind === "question" ? texts.approvalTitleQuestion
    : texts.approvalTitleTool;
}

// 标题栏写处理状态：待处理橙色写要你做什么，提交中蓝色，已允许或已选绿色，已拒绝、别处处理、已失效灰色。
function approvalHeader(approval: Approval, texts: ApprovalTexts): object {
  if (approval.state === "sending" || approval.state === "open") return header("approval", kindTitle(approval, texts));
  if (approval.state === "answering") return header("progress", texts.approvalAnswering, { icon: "loading_outlined" });
  if (approval.state === "answered") {
    if (approval.chosen === "deny") return header("ended", texts.approvalDenied, { icon: "reject_filled" });
    if (approval.chosen === "allow") return header("success", texts.approvalAllowed);
    const choice = approval.choices.find(item => item.id === approval.chosen);
    return header("success", texts.approvalChosen + (choice !== undefined ? choice.label : approval.chosen ?? ""));
  }
  if (approval.state === "elsewhere") return header("ended", texts.approvalElsewhere);
  return header("ended", kindTitle(approval, texts));
}

export function renderApprovalCard(approval: Approval, texts: ApprovalTexts): object {
  // 标题和正文都来自 agent：标题转义后加粗（空白时用类别标题），正文用 plain_text，不解析任何标记。
  const elements: object[] = [{ tag: "markdown", content: "**" + escapeMarkdown(approval.title, kindTitle(approval, texts)) + "**" }];
  if (approval.body !== "") elements.push(text(approval.body));
  if (approval.state === "sending" || approval.state === "open") {
    if (approval.choices.length === 0) {
      elements.push(note(texts.approvalAnswerInPaseo));
    } else {
      elements.push(buttonGroup(approval, false));
      if (approval.note === "retry") {
        elements.push({ tag: "markdown", text_size: "notation", icon: { tag: "standard_icon", token: "warning_filled", color: "orange" },
          content: texts.approvalRetry });
      }
    }
  } else if (approval.state === "answering") {
    if (approval.choices.length > 0) elements.push(buttonGroup(approval, true));
  } else if (approval.state === "failed" || approval.state === "dropped") {
    elements.push(note(texts.approvalAnswerInPaseo));
  }
  return { schema: "2.0", config: { update_multi: true, width_mode: "fill" }, header: approvalHeader(approval, texts), body: { elements } };
}

export function judgeAction(state: PluginState, action: CardAction): ActionVerdict {
  const value = action.value;
  if (typeof value !== "object" || value === null) return { kind: "ignore" };
  const fields = value as Record<string, unknown>;
  if (fields.fb !== 1) return { kind: "ignore" };
  const id = fields.a;
  const nonce = fields.n;
  const choiceId = fields.c;
  if (typeof id !== "string" || typeof nonce !== "string" || typeof choiceId !== "string") return { kind: "ignore" };
  const approval = state.approvals.find(item => item.id === id);
  if (approval === undefined) return { kind: "stale" };
  if (approval.chatId !== action.chatId || approval.messageId === null ||
      approval.messageId !== action.messageId) return { kind: "stale" };
  const binding = state.bindings.find(item => item.chatId === approval.chatId);
  if (binding === undefined || binding.ownerOpenId !== action.operatorOpenId) return { kind: "forbidden" };
  if (nonce !== approval.nonce) return { kind: "stale" };
  if (approval.state !== "open") return { kind: "settled", approval };
  const choice = approval.choices.find(item => item.id === choiceId);
  if (choice === undefined) return { kind: "stale" };
  return { kind: "accept", approval, choice };
}

function timestamp(now: string): number {
  const time = Date.parse(now);
  if (!Number.isFinite(time)) throw new Error("INVALID_TIME");
  return time;
}

function at(time: number, delta: number): string {
  return new Date(time + delta).toISOString();
}

export function markApprovalSent(approval: Approval, result: SendResult, now: string): Approval {
  if (approval.state !== "sending") return approval;
  const time = timestamp(now);
  if (result.kind === "sent") {
    return { ...approval, state: "open", messageId: result.messageId, attempts: 0, nextAt: now };
  }
  if (result.kind === "rate_limited") {
    const raw = result.retryAfterMs ?? 0;
    const hint = Number.isFinite(raw) || raw === Infinity ? raw : 0;
    const wait = Math.min(RATE_LIMIT_MAX_MS, Math.max(hint, APPROVAL_RATE_LIMIT_MIN_MS));
    return { ...approval, nextAt: at(time, wait) };
  }
  const attempts = approval.attempts + 1;
  const nextAt = at(time, backoff(approval.attempts));
  if (attempts >= APPROVAL_MAX_FAILURES) return { ...approval, attempts, nextAt, state: "dropped" };
  return { ...approval, attempts, nextAt };
}

export function markAnswering(approval: Approval, choiceId: string): Approval {
  if (approval.state !== "open") return approval;
  const choice = approval.choices.find(item => item.id === choiceId);
  if (choice === undefined) return approval;
  return { ...approval, state: "answering", chosen: choiceId, note: null, attempts: 0 };
}

export function applyRespond(approval: Approval, result: RespondResult, now: string): Approval {
  if (approval.state !== "answering") return approval;
  if (result.kind === "resolved") return { ...approval, state: "answered" };
  if (result.kind === "gone") return { ...approval, state: "elsewhere" };
  if (result.kind === "invalid") {
    return { ...approval, state: "open", chosen: null, note: "retry", attempts: 0 };
  }
  if (result.kind === "busy") return approval;
  const time = timestamp(now);
  const attempts = approval.attempts + 1;
  const nextAt = at(time, backoff(approval.attempts));
  if (attempts >= APPROVAL_MAX_FAILURES) {
    return { ...approval, state: "open", chosen: null, note: "retry", attempts: 0, nextAt };
  }
  return { ...approval, attempts, nextAt };
}

// P022-B4: states in which the plugin knows the agent no longer waits on that request.
const SETTLED_APPROVAL_STATES = new Set<Approval["state"]>(["answered", "elsewhere"]);

/**
 * P022-B4: re-check a waiting progress result against the latest approval records.
 * A progress read lists pending requests first and walks the timeline afterwards, so its
 * result can arrive after the user already answered. Waiting stays only while some listed
 * request is not known to be settled; unknown ids (no list) keep the flag as read.
 */
export function openWaiting(progress: AgentProgress | null, approvals: readonly Approval[], agentId: string): AgentProgress | null {
  if (progress === null || !progress.waiting || progress.pendingIds === undefined) return progress;
  const settled = (requestId: string) => requestId !== "" && approvals.some(row =>
    row.agentId === agentId && row.requestId === requestId && SETTLED_APPROVAL_STATES.has(row.state));
  return progress.pendingIds.every(settled) ? { ...progress, waiting: false } : progress;
}

export function reconcileApprovals(approvals: Approval[], agentId: string, pendingIds: string[]): Approval[] {
  const pending = new Set(pendingIds);
  return approvals.map((approval): Approval => {
    if (approval.agentId !== agentId) return approval;
    if (pending.has(approval.requestId)) return approval;
    if (approval.state === "sending" || approval.state === "open") return { ...approval, state: "elsewhere" };
    if (approval.state === "answering") return { ...approval, state: "answered" };
    return approval;
  });
}
