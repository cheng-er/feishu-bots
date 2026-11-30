import type { Approval, PluginState } from "../../shared/state.ts";
import { en } from "../../shared/i18n/en.ts";
import { settingsCommand, stopCommand, zhCN } from "../../shared/i18n/zh-CN.ts";
import type { CardAction, NormalizedMessage, PermissionReply, PermissionRequest } from "./types.ts";
import { isBlank } from "./text.ts";

export const QUESTION_SUBMIT_CHOICE_ID = "q:submit";
export const QUESTION_CHOICE_BUTTON_MAX = 5;
export const QUESTION_OPEN_PREVIEW_MAX = 40;
export const QUESTION_CHOICE_LABEL_MAX = 100;
export const QUESTION_OPEN_ANSWER_MAX_CHARS = 2000;
export const QUESTION_CARD_MAX_BYTES = 28 * 1024;
export const MULTI_SELECT_COMMA_RE = /[,，]/;

const NONCE_HEX32_RE = /^[0-9a-f]{32}$/;
const NONCE_MASK_128 = (1n << 128n) - 1n;
const utf8Encoder = new TextEncoder();

export type QuestionItem = PermissionRequest["questions"][number];
export type EncodedAnswer = number | number[] | string;
export type QuestionControlKind = "buttons" | "select" | "multi_select" | "open_text";

export type AnsweredSummaryItem = {
  index: number;
  question: QuestionItem;
  encoded: EncodedAnswer;
  display: string;
  isOpen: boolean;
};

export type QuestionStepPlan =
  | {
    phase: "question";
    stepIndex: number;
    total: number;
    current: QuestionItem;
    control: QuestionControlKind;
    answered: AnsweredSummaryItem[];
    showSubmit: false;
    showRestart: boolean;
  }
  | {
    phase: "confirm";
    total: number;
    answered: AnsweredSummaryItem[];
    showSubmit: true;
    showRestart: true;
  };

export type QuestionThreadAnchor = {
  threadId?: string;
  rootId?: string;
  replyToMessageId?: string;
  cardMessageId?: string | null;
};

export type OpenQuestionWaiter = {
  approvalId: string;
  jobId: string;
  chatId: string;
  messageId: string;
  ownerOpenId: string;
  nonce: string;
  stepIndex: number;
  answers: EncodedAnswer[];
  thread?: QuestionThreadAnchor;
};

export type QuestionActionPayload =
  | { op: "pick"; approvalId: string; nonce: string; stepIndex: number; optionIndex: number; rawAnswers: unknown; thread?: QuestionThreadAnchor }
  | { op: "select"; approvalId: string; nonce: string; stepIndex: number; option: string | undefined; rawAnswers: unknown; thread?: QuestionThreadAnchor }
  | { op: "multi"; approvalId: string; nonce: string; stepIndex: number; formValue: unknown; rawAnswers: unknown; thread?: QuestionThreadAnchor }
  | { op: "submit"; approvalId: string; nonce: string; rawAnswers: unknown; thread?: QuestionThreadAnchor }
  | { op: "restart"; approvalId: string; nonce: string; thread?: QuestionThreadAnchor };

export type QuestionActionVerdict =
  | { kind: "ignore" }
  | { kind: "expired"; approval?: Approval }
  | { kind: "forbidden" }
  | { kind: "settled"; approval: Approval }
  | { kind: "proceed"; approval: Approval; payload: QuestionActionPayload };

export type QuestionTransition =
  | { kind: "invalid" }
  | { kind: "empty_multi" }
  | { kind: "update"; answers: EncodedAnswer[] }
  | { kind: "submit"; answers: EncodedAnswer[]; reply: PermissionReply; summaryLabel: string };

export function utf8ByteLength(value: string): number {
  return utf8Encoder.encode(value).byteLength;
}

export function cardJsonByteLength(card: object): number {
  return utf8ByteLength(JSON.stringify(card));
}

export function charCount(value: string): number {
  return Array.from(value).length;
}

export function isOpenAnswerTooLong(answer: string): boolean {
  return charCount(answer) > QUESTION_OPEN_ANSWER_MAX_CHARS;
}

/** Deterministically advances a 32-hex approval nonce to invalidate prior card versions across restarts. */
export function advanceQuestionNonce(nonce: string): string {
  const hex = NONCE_HEX32_RE.test(nonce) ? nonce : "0".repeat(32);
  const next = (BigInt("0x" + hex) + 1n) & NONCE_MASK_128;
  return next.toString(16).padStart(32, "0");
}

/** Surrogate-pair-safe UTF-16 length clipper (guarantees result.length <= max). */
export function clipQuestionText(value: string, max: number): string {
  if (value.length <= max) return value;
  if (max <= 1) return "…".slice(0, Math.max(0, max));
  let cut = value.slice(0, max - 1);
  const last = cut.length > 0 ? cut.charCodeAt(cut.length - 1) : 0;
  if (last >= 0xd800 && last <= 0xdbff) cut = cut.slice(0, -1);
  return cut + "…";
}

/** Code-point-safe single-line preview for open-text answers (first 40 characters + ellipsis when longer). */
export function formatOpenAnswerPreview(answer: string, maxChars = QUESTION_OPEN_PREVIEW_MAX): string {
  const singleLine = answer.replace(/\r?\n/g, " ");
  const chars = Array.from(singleLine);
  if (chars.length <= maxChars) return singleLine;
  return chars.slice(0, maxChars).join("") + "…";
}

export function hasMultiSelectCommaOption(questions: readonly QuestionItem[]): boolean {
  return questions.some(q => q.multiSelect && q.options.some(opt => MULTI_SELECT_COMMA_RE.test(opt)));
}

export function isSimpleQuestionRequest(request: PermissionRequest): boolean {
  if (request.kind !== "question" || request.questions.length !== 1) return false;
  const q = request.questions[0];
  return !q.multiSelect && q.options.length >= 1 && q.options.length <= QUESTION_CHOICE_BUTTON_MAX;
}

/**
 * Resolves the answer key for every question in request order.
 * Follows server/core/approval.ts:808 (header when non-empty, else question text).
 * If two questions share the same header, falls back to question text for colliding items.
 * Returns null if keys still collide or any key is empty (Q5 fallback to Paseo).
 */
export function resolveQuestionKeys(questions: readonly QuestionItem[]): string[] | null {
  if (questions.length === 0) return null;
  const preferred = questions.map(q => (q.header !== null && q.header !== "" ? q.header : q.question));
  const counts = new Map<string, number>();
  for (const key of preferred) {
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const resolved = questions.map((q, i) => ((counts.get(preferred[i]) ?? 0) > 1 ? q.question : preferred[i]));
  const seen = new Set<string>();
  for (const key of resolved) {
    if (!key || seen.has(key)) return null;
    seen.add(key);
  }
  return resolved;
}

export function isRichQuestionRequest(request: PermissionRequest): boolean {
  if (request.kind !== "question" || request.questions.length === 0) return false;
  if (isSimpleQuestionRequest(request)) return false;
  if (hasMultiSelectCommaOption(request.questions)) return false;
  return resolveQuestionKeys(request.questions) !== null;
}

export function usesQuestionCardRequest(request: PermissionRequest): boolean {
  if (request.kind !== "question" || request.questions.length === 0) return false;
  if (isSimpleQuestionRequest(request)) return false;
  return isRichQuestionRequest(request) || hasMultiSelectCommaOption(request.questions);
}

export function isRichQuestionApproval(approval: Approval): boolean {
  return approval.kind === "question" &&
    (approval.choices.length === 0 || approval.choices.some(choice => choice.id === QUESTION_SUBMIT_CHOICE_ID));
}

export function questionControlFor(question: QuestionItem): QuestionControlKind {
  if (question.options.length === 0) return "open_text";
  if (question.multiSelect) return "multi_select";
  if (question.options.length > QUESTION_CHOICE_BUTTON_MAX) return "select";
  return "buttons";
}

export function formatAnswerForPaseo(question: QuestionItem, encoded: EncodedAnswer): string {
  if (typeof encoded === "number") return question.options[encoded] ?? "";
  if (Array.isArray(encoded)) return encoded.map(idx => question.options[idx] ?? "").join(", ");
  return encoded;
}

export function formatAnswerForDisplay(question: QuestionItem, encoded: EncodedAnswer): string {
  if (question.options.length === 0 && typeof encoded === "string") {
    return formatOpenAnswerPreview(encoded);
  }
  const raw = formatAnswerForPaseo(question, encoded);
  return clipQuestionText(raw.replace(/\r?\n/g, " "), QUESTION_CHOICE_LABEL_MAX);
}

function isValidIndex(value: unknown, optionCount: number): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value < optionCount;
}

export function validateEncodedAnswers(
  questions: readonly QuestionItem[],
  raw: unknown,
  exactLength?: number,
): EncodedAnswer[] | null {
  let parsed: unknown = raw;
  if (typeof raw === "string") {
    try {
      parsed = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  if (!Array.isArray(parsed)) return null;
  if (exactLength !== undefined ? parsed.length !== exactLength : parsed.length > questions.length) {
    return null;
  }
  const out: EncodedAnswer[] = [];
  for (let i = 0; i < parsed.length; i++) {
    const q = questions[i];
    const item = parsed[i];
    if (!q) return null;
    if (q.options.length === 0) {
      if (typeof item !== "string" || isBlank(item) || isOpenAnswerTooLong(item)) return null;
      out.push(item);
    } else if (q.multiSelect) {
      if (!Array.isArray(item) || item.length === 0) return null;
      const seen = new Set<number>();
      const indices: number[] = [];
      for (const entry of item) {
        if (!isValidIndex(entry, q.options.length) || seen.has(entry)) return null;
        seen.add(entry);
        indices.push(entry);
      }
      out.push(indices);
    } else {
      if (!isValidIndex(item, q.options.length)) return null;
      out.push(item);
    }
  }
  return out;
}

export function parseSingleSelectIndex(option: string | undefined, optionCount: number): number | null {
  if (typeof option !== "string" || !/^\d+$/.test(option)) return null;
  const idx = Number(option);
  return isValidIndex(idx, optionCount) ? idx : null;
}

export function parseMultiSelectIndices(formValue: unknown, optionCount: number): number[] {
  if (!formValue || typeof formValue !== "object" || Array.isArray(formValue)) return [];
  const rec = formValue as Record<string, unknown>;
  if (!Object.hasOwn(rec, "selected")) return [];
  const rawSelected = rec.selected;
  const rawList = Array.isArray(rawSelected)
    ? rawSelected
    : typeof rawSelected === "string" && rawSelected.length > 0
    ? [rawSelected]
    : [];
  const seen = new Set<number>();
  const out: number[] = [];
  for (const item of rawList) {
    const text = typeof item === "number" ? String(item) : typeof item === "string" ? item : "";
    if (!/^\d+$/.test(text)) continue;
    const idx = Number(text);
    if (isValidIndex(idx, optionCount) && !seen.has(idx)) {
      seen.add(idx);
      out.push(idx);
    }
  }
  return out;
}

export function planQuestionStep(questions: readonly QuestionItem[], answers: readonly EncodedAnswer[]): QuestionStepPlan {
  const answered: AnsweredSummaryItem[] = [];
  const count = Math.min(answers.length, questions.length);
  for (let i = 0; i < count; i++) {
    const q = questions[i];
    const encoded = answers[i];
    answered.push({
      index: i,
      question: q,
      encoded,
      display: formatAnswerForDisplay(q, encoded),
      isOpen: q.options.length === 0,
    });
  }
  if (answered.length < questions.length) {
    const stepIndex = answered.length;
    const current = questions[stepIndex];
    const control = questionControlFor(current);
    return {
      phase: "question",
      stepIndex,
      total: questions.length,
      current,
      control,
      answered,
      showSubmit: false,
      showRestart: control === "open_text",
    };
  }
  return {
    phase: "confirm",
    total: questions.length,
    answered,
    showSubmit: true,
    showRestart: true,
  };
}

export function buildQuestionReply(
  questions: readonly QuestionItem[],
  answers: readonly EncodedAnswer[],
): PermissionReply | null {
  if (hasMultiSelectCommaOption(questions)) return null;
  const keys = resolveQuestionKeys(questions);
  if (!keys) return null;
  const validated = validateEncodedAnswers(questions, answers, questions.length);
  if (!validated) return null;
  const entries: Array<[string, string]> = questions.map((q, i) => [keys[i], formatAnswerForPaseo(q, validated[i])]);
  // Object.fromEntries creates own enumerable properties safely even for "__proto__".
  return { behavior: "allow", updatedInput: { answers: Object.fromEntries(entries) } };
}

export function extractSubmittedAnswerLines(approval: Approval): Array<{ key: string; value: string }> | null {
  const choice = approval.choices.find(item => item.id === QUESTION_SUBMIT_CHOICE_ID);
  if (!choice) return null;
  const updated = choice.reply.updatedInput;
  if (!updated || typeof updated !== "object" || Array.isArray(updated)) return null;
  const answers = (updated as Record<string, unknown>).answers;
  if (!answers || typeof answers !== "object" || Array.isArray(answers)) return null;
  const entries = Object.entries(answers as Record<string, unknown>).filter(([, v]) => typeof v === "string");
  return entries.length > 0 ? entries.map(([key, value]) => ({ key, value: value as string })) : null;
}

function extractCallbackThread(fields: Record<string, unknown>): QuestionThreadAnchor | undefined {
  const tid = typeof fields.tid === "string" && fields.tid.trim().length > 0 && fields.tid.length <= 256
    ? fields.tid.trim()
    : undefined;
  const rid = typeof fields.rid === "string" && fields.rid.trim().length > 0 && fields.rid.length <= 256
    ? fields.rid.trim()
    : undefined;
  if (!tid && !rid) return undefined;
  return { ...(tid ? { threadId: tid } : {}), ...(rid ? { rootId: rid } : {}) };
}

export function judgeQuestionAction(state: PluginState, action: CardAction): QuestionActionVerdict {
  const value = action.value;
  if (typeof value !== "object" || value === null || Array.isArray(value)) return { kind: "ignore" };
  const fields = value as Record<string, unknown>;
  if (fields.fb !== 2) return { kind: "ignore" };
  const approvalId = fields.a;
  const nonce = fields.n;
  const op = fields.op;
  if (typeof approvalId !== "string" || typeof nonce !== "string" || typeof op !== "string") {
    return { kind: "ignore" };
  }
  if (op !== "pick" && op !== "select" && op !== "multi" && op !== "submit" && op !== "restart") {
    return { kind: "ignore" };
  }
  const approval = state.approvals.find(item => item.id === approvalId);
  if (approval === undefined) return { kind: "expired" };
  if (approval.kind !== "question" || approval.chatId !== action.chatId ||
      approval.messageId === null || approval.messageId !== action.messageId) {
    return { kind: "expired" };
  }
  const binding = state.bindings.find(item => item.chatId === approval.chatId);
  if (binding === undefined || binding.ownerOpenId !== action.operatorOpenId) {
    return { kind: "forbidden" };
  }
  if (nonce !== approval.nonce) return { kind: "expired" };
  if (approval.state === "answering" || approval.state === "answered") {
    return { kind: "settled", approval };
  }
  if (approval.state !== "open") return { kind: "expired", approval };

  const thread = extractCallbackThread(fields);
  if (op === "restart") {
    return { kind: "proceed", approval, payload: { op: "restart", approvalId, nonce, ...(thread ? { thread } : {}) } };
  }
  if (op === "submit") {
    return {
      kind: "proceed",
      approval,
      payload: { op: "submit", approvalId, nonce, rawAnswers: fields.ans, ...(thread ? { thread } : {}) },
    };
  }
  const stepIndex = fields.i;
  if (typeof stepIndex !== "number" || !Number.isInteger(stepIndex) || stepIndex < 0) {
    return { kind: "expired", approval };
  }
  if (op === "pick") {
    const optionIndex = fields.o;
    if (typeof optionIndex !== "number" || !Number.isInteger(optionIndex) || optionIndex < 0) {
      return { kind: "expired", approval };
    }
    return {
      kind: "proceed",
      approval,
      payload: { op: "pick", approvalId, nonce, stepIndex, optionIndex, rawAnswers: fields.ans, ...(thread ? { thread } : {}) },
    };
  }
  if (op === "select") {
    return {
      kind: "proceed",
      approval,
      payload: { op: "select", approvalId, nonce, stepIndex, option: action.option, rawAnswers: fields.ans, ...(thread ? { thread } : {}) },
    };
  }
  return {
    kind: "proceed",
    approval,
    payload: { op: "multi", approvalId, nonce, stepIndex, formValue: action.formValue, rawAnswers: fields.ans, ...(thread ? { thread } : {}) },
  };
}

export function advanceQuestionFlow(
  questions: readonly QuestionItem[],
  payload: QuestionActionPayload,
): QuestionTransition {
  if (questions.length === 0 || hasMultiSelectCommaOption(questions)) return { kind: "invalid" };
  if (payload.op === "restart") {
    return { kind: "update", answers: [] };
  }
  if (payload.op === "submit") {
    const answers = validateEncodedAnswers(questions, payload.rawAnswers, questions.length);
    if (!answers) return { kind: "invalid" };
    const reply = buildQuestionReply(questions, answers);
    if (!reply) return { kind: "invalid" };
    const summaryRaw = questions.map((q, idx) => formatAnswerForDisplay(q, answers[idx])).join(" / ");
    const summaryLabel = clipQuestionText(summaryRaw.trim() || "answered", QUESTION_CHOICE_LABEL_MAX);
    return { kind: "submit", answers, reply, summaryLabel };
  }
  if (payload.stepIndex < 0 || payload.stepIndex >= questions.length) return { kind: "invalid" };
  const prev = validateEncodedAnswers(questions, payload.rawAnswers, payload.stepIndex);
  if (!prev) return { kind: "invalid" };
  const current = questions[payload.stepIndex];
  const control = questionControlFor(current);

  if (payload.op === "pick") {
    if (control !== "buttons" || !isValidIndex(payload.optionIndex, current.options.length)) {
      return { kind: "invalid" };
    }
    return { kind: "update", answers: [...prev, payload.optionIndex] };
  }
  if (payload.op === "select") {
    if (control !== "select") return { kind: "invalid" };
    const chosen = parseSingleSelectIndex(payload.option, current.options.length);
    if (chosen === null) return { kind: "invalid" };
    return { kind: "update", answers: [...prev, chosen] };
  }
  if (control !== "multi_select") return { kind: "invalid" };
  const indices = parseMultiSelectIndices(payload.formValue, current.options.length);
  if (indices.length === 0) return { kind: "empty_multi" };
  return { kind: "update", answers: [...prev, indices] };
}

export function isReservedQuestionCommand(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  const lower = trimmed.toLowerCase();
  return (
    trimmed === stopCommand ||
    trimmed === settingsCommand ||
    trimmed === zhCN.m3WelcomeFollowUpSettings ||
    trimmed === zhCN.groupStatusCommand ||
    trimmed === zhCN.questionCommandNewChat ||
    lower === "settings" ||
    lower === en.m3WelcomeFollowUpSettings.toLowerCase() ||
    lower === en.groupStatusCommand.toLowerCase() ||
    lower === en.questionCommandNewChat.toLowerCase() ||
    lower === "new session"
  );
}

export function matchesGroupThread(
  expected: QuestionThreadAnchor | undefined,
  incoming: Pick<NormalizedMessage, "threadId" | "rootId">,
): boolean {
  const inThread = incoming.threadId?.trim() || null;
  const inRoot = incoming.rootId?.trim() || null;
  // Messages in the group main chat (no threadId and no rootId) never match a card thread.
  if (inThread === null && inRoot === null) return false;
  if (!expected) return false;
  const expThread = expected.threadId?.trim() || null;
  const expRoot = expected.rootId?.trim() || expected.replyToMessageId?.trim() || null;
  if (expThread !== null && inThread !== null) {
    return expThread === inThread;
  }
  if (expThread !== null && inThread === null) {
    return expRoot !== null && inRoot === expRoot;
  }
  if (inRoot !== null) {
    if (expRoot !== null && inRoot === expRoot) return true;
    if (expected.cardMessageId && inRoot === expected.cardMessageId) return true;
  }
  return false;
}

export function matchesOpenQuestionMessage(
  waiter: OpenQuestionWaiter,
  message: NormalizedMessage,
  strippedText: string,
  botOpenId: string | null,
  hasInlineMedia = false,
): string | null {
  if (message.chatId !== waiter.chatId) return null;
  if (message.senderType !== "user" || message.senderOpenId !== waiter.ownerOpenId) return null;
  if (message.media || hasInlineMedia) return null;
  if (message.chatType === "group") {
    if (!botOpenId || !message.mentions.some(mention => mention.openId === botOpenId)) return null;
    if (!matchesGroupThread(waiter.thread, message)) return null;
  }
  if (isBlank(strippedText) || isReservedQuestionCommand(strippedText)) return null;
  return strippedText;
}
