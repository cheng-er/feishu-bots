import { realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, normalize, parse, resolve, sep } from "node:path";
import type { Approval, UploadedFileRef } from "../../shared/state.ts";
import { zhCN } from "../../shared/i18n/zh-CN.ts";
import {
  ALLOW_TASK_CHOICE_ID,
  HIGH_RISK_RULES,
  approvalAutoAllowKey,
  approvalAutoAllowTarget,
  approvalViewMeta,
  assessApprovalRisk,
  isPathWithinCwd,
  type ApprovalPathCheck,
  type ApprovalViewMeta,
} from "../core/approval.ts";
import type { ErrorCode } from "../core/errors.ts";
import {
  QUESTION_SUBMIT_CHOICE_ID,
  advanceQuestionFlow,
  advanceQuestionNonce,
  isOpenAnswerTooLong,
  isRichQuestionApproval,
  matchesOpenQuestionMessage,
  planQuestionStep,
  usesQuestionCardRequest,
  type EncodedAnswer,
  type OpenQuestionWaiter,
  type QuestionActionPayload,
  type QuestionItem,
  type QuestionThreadAnchor,
} from "../core/question-flow.ts";
import type { CardActionResponse, NormalizedMessage, PermissionReply, PermissionRequest, ReplyThreadTarget, RespondResult, SendResult } from "../core/types.ts";
import type { OpenQuestionApplyResult, OpenQuestionMatch, QuestionCardOutcome } from "./question-card.ts";
import { logDiagnostic } from "../diag/log.ts";
import type { TimerClock } from "../paseo/deadline.ts";
import type { StateStore } from "../store/state-store.ts";

const DRIVE_RELATIVE_RE = /^[A-Za-z]:(?![\\/])/;
const DOT_DOT_SEG_RE = /(?:^|[\\/])\.\.(?:$|[\\/])/;

async function resolveRealPathStepByStep(rawTarget: string, cwdReal: string): Promise<string | null> {
  if (DRIVE_RELATIVE_RE.test(rawTarget)) return null;
  let current: string;
  let rest: string;
  if (isAbsolute(rawTarget)) {
    const parsed = parse(rawTarget);
    if (!parsed.root) return null;
    try {
      current = await realpath(parsed.root);
    } catch {
      return null;
    }
    rest = rawTarget.slice(parsed.root.length);
  } else {
    current = cwdReal;
    rest = rawTarget;
  }
  const missingTail: string[] = [];
  for (const seg of rest.split(/[\\/]+/)) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      if (missingTail.length > 0) {
        missingTail.pop();
      } else {
        try {
          current = await realpath(dirname(current));
        } catch {
          return null;
        }
      }
      continue;
    }
    if (missingTail.length > 0) {
      missingTail.push(seg);
      continue;
    }
    try {
      current = await realpath(join(current, seg));
    } catch (error) {
      if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
        missingTail.push(seg);
      } else {
        return null;
      }
    }
  }
  return missingTail.length > 0 ? join(current, ...missingTail) : current;
}

async function resolveRealPathWithFallback(rawTarget: string, cwdReal: string): Promise<string | null> {
  const trimmed = rawTarget.trim();
  if (!trimmed || DRIVE_RELATIVE_RE.test(trimmed)) return null;
  if (DOT_DOT_SEG_RE.test(trimmed)) return resolveRealPathStepByStep(trimmed, cwdReal);
  let candidate = resolve(cwdReal, trimmed);
  const missingTail: string[] = [];
  for (;;) {
    try {
      const real = await realpath(candidate);
      return missingTail.length > 0 ? join(real, ...missingTail.reverse()) : real;
    } catch (error) {
      if ((error as NodeJS.ErrnoException | undefined)?.code !== "ENOENT") return null;
      const parent = dirname(candidate);
      if (parent === candidate) return null;
      missingTail.push(basename(candidate));
      candidate = parent;
    }
  }
}

async function resolveExistingRealPath(raw: string | null | undefined): Promise<string | null> {
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  if (!trimmed || DRIVE_RELATIVE_RE.test(trimmed) || !isAbsolute(trimmed)) return null;
  try {
    return await realpath(trimmed);
  } catch {
    return null;
  }
}

/**
 * Verifies approval paths using fs.realpath on this host:
 * - shell: resolves request.cwd, falling back to agent cwd when request.cwd is empty (fails closed with resolvedCwd: null if missing/unresolvable/non-local).
 * - edit/write: resolves cwd and target (falling back to nearest existing ancestor) and verifies containment.
 */
export async function verifyApprovalPath(
  request: PermissionRequest,
  cwd: string | null | undefined,
  opts?: { isLocal?: boolean },
): Promise<ApprovalPathCheck | undefined> {
  const detailType = request.detailType ?? null;
  if (detailType === "shell") {
    if (opts?.isLocal === false) return { resolvedCwd: null };
    const rawCwd = typeof request.cwd === "string" && request.cwd.trim().length > 0 ? request.cwd : cwd;
    return { resolvedCwd: await resolveExistingRealPath(rawCwd) };
  }
  if (detailType === null || !(HIGH_RISK_RULES.outsideCwdActions as readonly string[]).includes(detailType)) {
    return undefined;
  }
  if (opts?.isLocal === false) return { pathWithinCwd: false, resolvedCwd: null };
  const targetPath = typeof request.targetPath === "string" && request.targetPath.trim().length > 0
    ? request.targetPath
    : null;
  if (targetPath === null) return { pathWithinCwd: false, resolvedCwd: null };
  const cwdReal = await resolveExistingRealPath(cwd);
  if (cwdReal === null) return { pathWithinCwd: false, resolvedCwd: null };
  const targetReal = await resolveRealPathWithFallback(targetPath, cwdReal);
  if (targetReal === null) return { pathWithinCwd: false, resolvedCwd: cwdReal };
  return { pathWithinCwd: isPathWithinCwd(targetReal, cwdReal) === true, resolvedCwd: cwdReal };
}

export type PendingCheckResult =
  | { kind: "pending"; request: PermissionRequest; cwd: string | null; isLocal?: boolean }
  | { kind: "gone" }
  | { kind: "unknown" };

export interface ApprovalChannel {
  sendCard(chatId: string, card: object, uuid: string): Promise<SendResult>;
  patchCard(messageId: string, card: object): Promise<SendResult>;
}

export interface ApprovalPort {
  respondPermission(agentId: string, requestId: string, reply: PermissionReply, signal?: AbortSignal): Promise<RespondResult>;
  respondAutoAllow?(jobId: string, agentId: string, requestId: string, reply: PermissionReply, signal?: AbortSignal): Promise<RespondResult>;
  checkPending?(agentId: string, requestId: string, signal?: AbortSignal): Promise<PendingCheckResult>;
}

export interface RateGate {
  wait(signal: AbortSignal): Promise<void>;
}

export type QuestionRenderState = {
  questions?: readonly QuestionItem[];
  answers?: readonly EncodedAnswer[];
  thread?: QuestionThreadAnchor;
};

// F5a functions, injected so this lane stays decoupled from i18n selection.
export interface ApprovalLogic {
  render(approval: Approval, meta?: ApprovalViewMeta, question?: QuestionRenderState): object; // = renderApprovalCard(approval, texts, meta)
  renderQuestion?(approval: Approval, question: QuestionRenderState): QuestionCardOutcome;
  markSent(approval: Approval, result: SendResult, now: string): Approval;
  markAnswering(approval: Approval, choiceId: string): Approval;
  applyRespond(approval: Approval, result: RespondResult, now: string): Approval;
  reconcile(approvals: Approval[], agentId: string, pendingIds: string[]): Approval[];
  staleText(): string; // = texts.approvalStale
  expiredText?(): string; // = texts.questionExpired
  selectAtLeastOneText?(): string; // = texts.questionSelectAtLeastOne
  tooLongText?(): string; // = texts.questionAnswerTooLong
}

export interface ApprovalLaneDeps {
  store: StateStore;
  channel: ApprovalChannel;
  port: ApprovalPort;
  clock: TimerClock & { now(): string };
  logic: ApprovalLogic;
  gate: RateGate;
  isActive(): boolean;
  isJobCurrent?(jobId: string): boolean;
  threadOf?(jobId: string): ReplyThreadTarget | undefined;
  ownerOf?(chatId: string): string | null;
  taskUploads?(jobId: string): readonly UploadedFileRef[] | undefined;
  onDropped?(approval: Approval): void;
}

export const APPROVAL_PATCH_MAX_FAILURES = 3;

const DIAG_COOLDOWN_MS = 300_000;
const PATCH_RETRY_BASE_MS = 1000;
const BUSY_RETRY_MS = 2000;
const BUSY_MAX_RETRIES = 5;
const REQUEST_META_MAX = 400;
const CLEARED_JOBS_MAX = 500;

/** Serial lane that sends and patches approval cards, forwards responses to Paseo, and tracks in-memory per-task auto-allow. */
export function createApprovalLane(deps: ApprovalLaneDeps): {
  kick(approvalId: string): void;
  accept(approvalId: string, choiceId: string): Promise<CardActionResponse>;
  reconcile(agentId: string, pendingIds: string[]): Promise<void>;
  resume(): void;
  stop(): Promise<void>;
  rememberMeta(approvalId: string, meta: ApprovalViewMeta): void;
  metaOf(approvalId: string): ApprovalViewMeta | undefined;
  rememberQuestions(approvalId: string, questions: readonly QuestionItem[]): void;
  questionsOf(approvalId: string): readonly QuestionItem[] | undefined;
  renderCard(approval: Approval): object;
  clearOpenWaiter(approvalId: string): void;
  handleQuestionAction(approvalId: string, payload: QuestionActionPayload, isStillCurrent: () => boolean): Promise<CardActionResponse>;
  matchOpenQuestion(input: {
    message: NormalizedMessage;
    text: string;
    botOpenId: string | null;
    hasInlineMedia?: boolean;
    isCurrent: (approval: Approval) => boolean;
  }): OpenQuestionMatch | null;
  applyOpenQuestionAnswer(match: OpenQuestionMatch): OpenQuestionApplyResult;
  tryAutoAllow(job: { id: string; agentId: string }, request: PermissionRequest, cwd: string | null, opts?: { isLocal?: boolean }): Promise<boolean>;
  filterAutoAllow(job: { id: string; agentId: string }, requests: readonly PermissionRequest[], cwd: string | null, opts?: { isLocal?: boolean }): Promise<{ remaining: PermissionRequest[]; autoAllowedIds: string[] }>;
  clearJob(jobId: string): void;
  clearAllAutoAllow(): void;
} {
  const queue = new Set<string>();
  const waitTimers = new Map<string, unknown>();
  const respondTimers = new Map<string, unknown>();
  const responding = new Map<string, Promise<void>>();
  const shown = new Map<string, string>();
  const patchFailures = new Map<string, number>();
  const lastDiag = new Map<string, number>();
  const busyRetries = new Map<string, number>();
  const busyExhausted = new Set<string>();
  const requestMeta = new Map<string, ApprovalViewMeta>();
  const questionDefs = new Map<string, readonly QuestionItem[]>();
  const questionDrafts = new Map<string, EncodedAnswer[]>();
  const questionThreads = new Map<string, QuestionThreadAnchor>();
  const openWaiters = new Map<string, OpenQuestionWaiter>();
  const jobAutoAllow = new Map<string, Set<string>>();
  const clearedJobs = new Set<string>();
  const autoAllowInflight = new Set<string>();
  const laneAbort = new AbortController();
  let stopped = false;
  let kickTimer: unknown | undefined;
  let running: Promise<void> | undefined;
  let stopping: Promise<void> | undefined;

  function active(): boolean {
    return !stopped && deps.isActive();
  }

  function nowMs(): number {
    return Date.parse(deps.clock.now());
  }

  function findApproval(id: string): Approval | undefined {
    return deps.store.get().approvals.find(item => item.id === id);
  }

  function rememberThreadAnchor(approvalId: string, thread: QuestionThreadAnchor): void {
    if (questionThreads.size >= REQUEST_META_MAX) {
      const oldest = questionThreads.keys().next().value;
      if (oldest !== undefined) questionThreads.delete(oldest);
    }
    questionThreads.set(approvalId, thread);
  }

  function resolveThreadAnchor(approval: Approval): QuestionThreadAnchor | undefined {
    const liveThread = deps.threadOf?.(approval.jobId);
    if (liveThread) {
      return {
        ...(liveThread.threadId ? { threadId: liveThread.threadId } : {}),
        ...(liveThread.rootId ? { rootId: liveThread.rootId } : {}),
        replyToMessageId: liveThread.replyToMessageId,
        cardMessageId: approval.messageId,
      };
    }
    const stored = questionThreads.get(approval.id);
    if (stored) {
      return { ...stored, cardMessageId: approval.messageId ?? stored.cardMessageId };
    }
    return undefined;
  }

  function questionStateFor(approval: Approval): QuestionRenderState | undefined {
    const questions = questionDefs.get(approval.id);
    const answers = questionDrafts.get(approval.id);
    const thread = resolveThreadAnchor(approval);
    if (!questions && !answers && !thread) return undefined;
    return {
      ...(questions ? { questions } : {}),
      ...(answers ? { answers } : {}),
      ...(thread ? { thread } : {}),
    };
  }

  function renderApprovalOutcome(approval: Approval, overrideQuestion?: QuestionRenderState): QuestionCardOutcome {
    const q = overrideQuestion ?? questionStateFor(approval);
    if (deps.logic.renderQuestion && isRichQuestionApproval(approval) && (q?.questions || approval.choices.length > 0)) {
      return deps.logic.renderQuestion(approval, q ?? {});
    }
    const card = deps.logic.render(approval, requestMeta.get(approval.id), q);
    return { card, isDesktopFallback: false, awaitsOpenText: false, overflowed: false, bytes: 0 };
  }

  function renderItem(approval: Approval): object {
    return renderApprovalOutcome(approval).card;
  }

  function fitsCardSize(
    approval: Approval,
    questions: readonly QuestionItem[],
    answers: readonly EncodedAnswer[],
  ): { fits: boolean; card: object } {
    const thread = resolveThreadAnchor(approval);
    const actual = renderApprovalOutcome(approval, {
      questions,
      answers,
      ...(thread ? { thread } : {}),
    });
    if (actual.overflowed || actual.isDesktopFallback) {
      return { fits: false, card: actual.card };
    }
    if (answers.length > 0 && answers.length < questions.length) {
      const projectedConfirm = renderApprovalOutcome(approval, {
        questions: questions.slice(0, answers.length),
        answers,
        ...(thread ? { thread } : {}),
      });
      if (projectedConfirm.overflowed || projectedConfirm.isDesktopFallback) {
        return { fits: false, card: actual.card };
      }
    }
    return { fits: true, card: actual.card };
  }

  function rememberMeta(approvalId: string, meta: ApprovalViewMeta): void {
    if (requestMeta.size >= REQUEST_META_MAX) {
      const oldest = requestMeta.keys().next().value;
      if (oldest !== undefined) requestMeta.delete(oldest);
    }
    requestMeta.set(approvalId, meta);
  }

  function metaOf(approvalId: string): ApprovalViewMeta | undefined {
    return requestMeta.get(approvalId);
  }

  function rememberQuestions(approvalId: string, questions: readonly QuestionItem[]): void {
    if (questionDefs.size >= REQUEST_META_MAX) {
      const oldest = questionDefs.keys().next().value;
      if (oldest !== undefined) questionDefs.delete(oldest);
    }
    questionDefs.set(approvalId, questions);
  }

  function questionsOf(approvalId: string): readonly QuestionItem[] | undefined {
    return questionDefs.get(approvalId);
  }

  function clearOpenWaiter(approvalId: string): void {
    openWaiters.delete(approvalId);
  }

  function syncOpenWaiter(approval: Approval, questions: readonly QuestionItem[], answers: readonly EncodedAnswer[]): void {
    if (!active() || approval.state !== "open" || approval.messageId === null) {
      openWaiters.delete(approval.id);
      return;
    }
    const threadAnchor = resolveThreadAnchor(approval);
    const outcome = renderApprovalOutcome(approval, {
      questions,
      answers,
      ...(threadAnchor ? { thread: threadAnchor } : {}),
    });
    if (outcome.isDesktopFallback || !outcome.awaitsOpenText) {
      openWaiters.delete(approval.id);
      return;
    }
    const plan = planQuestionStep(questions, answers);
    if (plan.phase !== "question" || plan.control !== "open_text") {
      openWaiters.delete(approval.id);
      return;
    }
    const ownerOpenId = approval.ownerOpenId ?? deps.ownerOf?.(approval.chatId) ?? null;
    if (!ownerOpenId) {
      openWaiters.delete(approval.id);
      return;
    }
    const thread = threadAnchor ?? { replyToMessageId: approval.jobId, cardMessageId: approval.messageId };
    if (openWaiters.size >= REQUEST_META_MAX) {
      const oldest = openWaiters.keys().next().value;
      if (oldest !== undefined) openWaiters.delete(oldest);
    }
    openWaiters.set(approval.id, {
      approvalId: approval.id,
      jobId: approval.jobId,
      chatId: approval.chatId,
      messageId: approval.messageId,
      ownerOpenId,
      nonce: approval.nonce,
      stepIndex: plan.stepIndex,
      answers: [...answers],
      thread,
    });
  }

  function markJobCleared(jobId: string): void {
    if (clearedJobs.size >= CLEARED_JOBS_MAX) {
      const oldest = clearedJobs.values().next().value;
      if (oldest !== undefined) clearedJobs.delete(oldest);
    }
    clearedJobs.add(jobId);
  }

  function clearJob(jobId: string): void {
    jobAutoAllow.delete(jobId);
    for (const [id, waiter] of openWaiters) {
      if (waiter.jobId === jobId) openWaiters.delete(id);
    }
    markJobCleared(jobId);
  }

  function clearAllAutoAllow(): void {
    for (const jobId of jobAutoAllow.keys()) markJobCleared(jobId);
    jobAutoAllow.clear();
    openWaiters.clear();
  }

  function allowTaskKeyFor(approval: Approval): string | null {
    if (!active() || clearedJobs.has(approval.jobId)) return null;
    if (deps.isJobCurrent && !deps.isJobCurrent(approval.jobId)) return null;
    const meta = requestMeta.get(approval.id);
    if (!meta || meta.risk === "high" || meta.autoAllowKey === null) return null;
    return meta.autoAllowKey;
  }

  function addJobAutoAllowKey(jobId: string, key: string): void {
    if (!active() || clearedJobs.has(jobId)) return;
    if (deps.isJobCurrent && !deps.isJobCurrent(jobId)) return;
    let keys = jobAutoAllow.get(jobId);
    if (!keys) {
      keys = new Set<string>();
      jobAutoAllow.set(jobId, keys);
    }
    keys.add(key);
  }

  async function tryAutoAllow(
    job: { id: string; agentId: string },
    request: PermissionRequest,
    cwd: string | null,
    opts?: { isLocal?: boolean },
  ): Promise<boolean> {
    if (!active() || clearedJobs.has(job.id)) return false;
    if (deps.isJobCurrent && !deps.isJobCurrent(job.id)) return false;
    const keys = jobAutoAllow.get(job.id);
    if (request.kind !== "tool") return false;
    if (typeof request.expiresAt === "string" && Number.isFinite(Date.parse(request.expiresAt)) && Date.parse(request.expiresAt) <= nowMs()) {
      return false;
    }
    let attachmentName: string | undefined;
    if (request.detailType === "read" && request.targetPath && opts?.isLocal !== false && deps.isJobCurrent) {
      const attachments = () => {
        const stored = deps.store.get().jobs.find(row => row.id === job.id && row.agentId === job.agentId);
        if (!stored) return [];
        return [...(stored.media?.upload ? [stored.media.upload] : []), ...(deps.taskUploads?.(job.id) ?? [])];
      };
      const candidates = attachments();
      if (candidates.length) {
        const path = request.targetPath;
        const targetPath = isAbsolute(path) ? path :
          cwd && isAbsolute(cwd) && !DRIVE_RELATIVE_RE.test(path) ? cwd + sep + path : null;
        const targetReal = targetPath === null ? null : await realpath(targetPath).catch(() => null);
        const attachment = candidates.find(file => isAbsolute(file.path) && targetReal === normalize(file.path));
        if (attachment && attachments().some(file => file.id === attachment.id && file.path === attachment.path)) {
          attachmentName = attachment.fileName;
        }
      }
    }
    if (attachmentName === undefined) {
      if (!keys || keys.size === 0) return false;
      const pathCheck = await verifyApprovalPath(request, cwd, opts);
      // High-risk actions require explicit confirmation even when allow_task was granted.
      if (assessApprovalRisk(request, cwd, pathCheck) === "high") return false;
      const key = approvalAutoAllowKey(request, cwd, pathCheck);
      if (key === null || !keys.has(key)) return false;
    }
    if (!active() || clearedJobs.has(job.id) || deps.isJobCurrent?.(job.id) === false) return false;
    const dedupeKey = job.agentId + ":" + request.requestId;
    if (autoAllowInflight.has(dedupeKey)) return true;
    autoAllowInflight.add(dedupeKey);
    try {
      const reply: PermissionReply = { behavior: "allow" };
      const result = deps.port.respondAutoAllow
        ? await deps.port.respondAutoAllow(job.id, job.agentId, request.requestId, reply, laneAbort.signal)
        : await deps.port.respondPermission(job.agentId, request.requestId, reply, laneAbort.signal);
      if (result.kind === "resolved") {
        logDiagnostic("INTERNAL", {
          operation: "approval.autoAllow",
          jobId: job.id,
          actionType: request.detailType ?? "other",
          target: attachmentName === undefined ? approvalAutoAllowTarget(request) :
            zhCN.mediaReadReceived.replace("{{fileName}}", () => attachmentName),
        });
        return true;
      }
      return result.kind === "gone";
    } catch {
      return false;
    } finally {
      autoAllowInflight.delete(dedupeKey);
    }
  }

  async function filterAutoAllow(
    job: { id: string; agentId: string },
    requests: readonly PermissionRequest[],
    cwd: string | null,
    opts?: { isLocal?: boolean },
  ): Promise<{ remaining: PermissionRequest[]; autoAllowedIds: string[] }> {
    const remaining: PermissionRequest[] = [];
    const autoAllowedIds: string[] = [];
    const seen = new Set<string>();
    for (const request of requests) {
      if (seen.has(request.requestId)) continue;
      seen.add(request.requestId);
      if (!active()) {
        remaining.push(request);
        continue;
      }
      const existing = deps.store.get().approvals.some(
        row => row.agentId === job.agentId && row.requestId === request.requestId,
      );
      if (!existing && await tryAutoAllow(job, request, cwd, opts)) {
        autoAllowedIds.push(request.requestId);
      } else {
        remaining.push(request);
      }
    }
    return { remaining, autoAllowedIds };
  }

  function reportDiag(code: ErrorCode, operation: string) {
    const time = nowMs();
    if (time - (lastDiag.get(operation) ?? -Infinity) >= DIAG_COOLDOWN_MS) {
      lastDiag.set(operation, time);
      logDiagnostic(code, { operation });
    }
  }

  function reportFailure(result: SendResult, operation: "approvalCard.create" | "approvalCard.patch") {
    if (result.kind === "rate_limited") reportDiag("FEISHU_RATE_LIMIT", operation);
    else if (result.kind === "rejected") reportDiag("FEISHU_REJECTED", operation);
    else if (result.kind === "unknown") reportDiag("FEISHU_UNAVAILABLE", operation);
  }

  function clearWait(id: string) {
    const timer = waitTimers.get(id);
    if (timer !== undefined) {
      deps.clock.clearTimeout(timer);
      waitTimers.delete(id);
    }
  }

  function scheduleKickIn(id: string, delayMs: number) {
    clearWait(id);
    if (!active()) return;
    const timer = deps.clock.setTimeout(() => {
      waitTimers.delete(id);
      kick(id);
    }, Math.max(0, delayMs));
    waitTimers.set(id, timer);
  }

  function scheduleKickAt(id: string, at: string, now: string) {
    scheduleKickIn(id, Date.parse(at) - Date.parse(now));
  }

  function clearRespondTimer(id: string) {
    const timer = respondTimers.get(id);
    if (timer !== undefined) {
      deps.clock.clearTimeout(timer);
      respondTimers.delete(id);
    }
  }

  function scheduleRespondIn(id: string, delayMs: number) {
    clearRespondTimer(id);
    if (!active()) return;
    const timer = deps.clock.setTimeout(() => {
      respondTimers.delete(id);
      startRespond(id, false);
    }, Math.max(0, delayMs));
    respondTimers.set(id, timer);
  }

  async function updateApproval(
    id: string,
    transform: (current: Approval) => Approval | null,
  ): Promise<Approval | null> {
    const box: { value: Approval | null } = { value: null };
    await deps.store.update(draft => {
      if (!active()) return;
      const index = draft.approvals.findIndex(item => item.id === id);
      if (index < 0) return;
      const next = transform(draft.approvals[index]);
      if (!next) return;
      draft.approvals[index] = next;
      box.value = next;
    });
    return box.value;
  }

  async function processSending(id: string, initial: Approval): Promise<void> {
    const now = deps.clock.now();
    if (Date.parse(now) < Date.parse(initial.nextAt)) {
      scheduleKickAt(id, initial.nextAt, now);
      return;
    }

    if (initial.kind === "question" && initial.choices.length === 0 && !questionDefs.has(id) && deps.port.checkPending) {
      let precheck: PendingCheckResult;
      try {
        precheck = await deps.port.checkPending(initial.agentId, initial.requestId, laneAbort.signal);
      } catch {
        precheck = { kind: "unknown" };
      }
      if (!active()) return;
      if (precheck.kind === "gone") {
        await updateApproval(id, current => (current.state === "sending" ? { ...current, state: "elsewhere" } : null));
        return;
      }
      if (precheck.kind === "pending" && usesQuestionCardRequest(precheck.request)) {
        rememberQuestions(id, precheck.request.questions);
      }
    }

    await deps.gate.wait(laneAbort.signal);

    // Stay synchronous from the final snapshot read into sendCard.
    if (!active()) return;
    const latest = findApproval(id);
    if (!latest || latest.state !== "sending") return;
    const recheckNow = deps.clock.now();
    if (Date.parse(recheckNow) < Date.parse(latest.nextAt)) {
      scheduleKickAt(id, latest.nextAt, recheckNow);
      return;
    }
    const card = renderItem(latest);
    const result = await deps.channel.sendCard(latest.chatId, card, "ap:" + latest.id);
    if (!active()) return;

    const beforeWrite = findApproval(id);
    if (!beforeWrite || beforeWrite.state !== "sending") return;

    const sentNow = deps.clock.now();
    const written = await updateApproval(id, current =>
      current.state === "sending" ? deps.logic.markSent(current, result, sentNow) : null,
    );
    if (!written || !active()) return;

    if (written.state === "open") {
      shown.set(id, JSON.stringify(renderItem(written)));
      patchFailures.delete(id);
      const questions = questionDefs.get(id);
      if (questions) syncOpenWaiter(written, questions, questionDrafts.get(id) ?? []);
    } else if (written.state === "sending") {
      if (result.kind !== "sent") reportFailure(result, "approvalCard.create");
      scheduleKickAt(id, written.nextAt, deps.clock.now());
    } else if (written.state === "dropped") {
      reportDiag("FEISHU_REJECTED", "approvalCard.dropped");
      deps.onDropped?.(written);
    } else if (result.kind !== "sent") {
      reportFailure(result, "approvalCard.create");
    }
  }

  async function processPatch(id: string, initial: Approval): Promise<void> {
    if (initial.state === "open" && initial.kind === "question" && initial.choices.length === 0 && !questionDrafts.has(id)) {
      return;
    }
    const initialWant = JSON.stringify(renderItem(initial));
    if (shown.get(id) === initialWant) return;

    await deps.gate.wait(laneAbort.signal);

    // Stay synchronous from the final snapshot read into patchCard.
    if (!active()) return;
    const latest = findApproval(id);
    if (!latest || latest.state === "sending" || latest.messageId === null) return;
    if (latest.state === "open" && latest.kind === "question" && latest.choices.length === 0 && !questionDrafts.has(id)) {
      return;
    }
    const outcome = renderApprovalOutcome(latest);
    if (outcome.isDesktopFallback || !outcome.awaitsOpenText) {
      openWaiters.delete(id);
    }
    const card = outcome.card;
    const want = JSON.stringify(card);
    if (shown.get(id) === want) return;
    const result = await deps.channel.patchCard(latest.messageId, card);
    if (!active()) return;

    if (result.kind === "sent") {
      shown.set(id, want);
      patchFailures.delete(id);
      return;
    }

    const failures = (patchFailures.get(id) ?? 0) + 1;
    if (failures >= APPROVAL_PATCH_MAX_FAILURES) {
      patchFailures.delete(id);
      shown.set(id, want);
      reportFailure(result, "approvalCard.patch");
    } else {
      patchFailures.set(id, failures);
      scheduleKickIn(id, PATCH_RETRY_BASE_MS * failures);
    }
  }

  async function processApproval(id: string): Promise<void> {
    clearWait(id);
    if (!active()) return;
    const initial = findApproval(id);
    if (!initial) return;
    if (initial.state === "sending") {
      await processSending(id, initial);
      return;
    }
    if (initial.messageId !== null) {
      await processPatch(id, initial);
    }
  }

  async function pump(): Promise<void> {
    while (active() && queue.size > 0) {
      const nextId = queue.values().next().value!;
      queue.delete(nextId);
      try {
        await processApproval(nextId);
      } catch {
        if (active()) reportDiag("INTERNAL", "approvalCard");
      }
    }
  }

  function kick(approvalId: string): void {
    if (!active()) return;
    queue.add(approvalId);
    if (running || kickTimer !== undefined) return;
    kickTimer = deps.clock.setTimeout(() => {
      kickTimer = undefined;
      if (!active()) return;
      running = pump().finally(() => {
        running = undefined;
        if (active() && queue.size > 0 && kickTimer === undefined) {
          const nextId = queue.values().next().value!;
          kick(nextId);
        }
      });
    }, 0);
  }

  async function runRespond(id: string, defer: boolean): Promise<void> {
    try {
      if (defer) {
        // Yield past accept()'s caller continuation so submission launches after accept returns.
        await Promise.resolve();
        await Promise.resolve();
      }
      if (!active()) return;
      const current = findApproval(id);
      if (!current || current.state !== "answering" || current.chosen === null) return;
      const expectedChosen = current.chosen;
      const choice = current.choices.find(item => item.id === expectedChosen);
      if (!choice) return;

      let result: RespondResult;
      if (deps.port.checkPending) {
        let precheck: PendingCheckResult;
        try {
          precheck = await deps.port.checkPending(current.agentId, current.requestId, laneAbort.signal);
        } catch {
          precheck = { kind: "unknown" };
        }
        if (!active()) return;
        const expiredByTime = precheck.kind === "pending" && typeof precheck.request.expiresAt === "string" &&
          Number.isFinite(Date.parse(precheck.request.expiresAt)) && Date.parse(precheck.request.expiresAt) <= nowMs();
        if (precheck.kind === "gone" || expiredByTime) {
          result = { kind: "gone" };
        } else {
          if (precheck.kind === "pending" && !requestMeta.has(id)) {
            const pathCheck = await verifyApprovalPath(precheck.request, precheck.cwd, { isLocal: precheck.isLocal });
            if (!active()) return;
            rememberMeta(id, approvalViewMeta(precheck.request, precheck.cwd, pathCheck));
          }
          if (precheck.kind === "pending" && !questionDefs.has(id) && usesQuestionCardRequest(precheck.request)) {
            rememberQuestions(id, precheck.request.questions);
          }
          const latestBeforeSubmit = findApproval(id);
          if (!latestBeforeSubmit || latestBeforeSubmit.state !== "answering" || latestBeforeSubmit.chosen !== expectedChosen) {
            return;
          }
          try {
            result = await deps.port.respondPermission(
              current.agentId,
              current.requestId,
              choice.reply as PermissionReply,
              laneAbort.signal,
            );
          } catch {
            result = { kind: "uncertain" };
          }
        }
      } else {
        try {
          result = await deps.port.respondPermission(
            current.agentId,
            current.requestId,
            choice.reply as PermissionReply,
            laneAbort.signal,
          );
        } catch {
          result = { kind: "uncertain" };
        }
      }
      if (!active()) return;
      if (result.kind !== "busy") {
        busyRetries.delete(id);
        busyExhausted.delete(id);
      }

      const beforeWrite = findApproval(id);
      if (!beforeWrite || beforeWrite.state !== "answering" || beforeWrite.chosen !== expectedChosen) {
        if (!beforeWrite || beforeWrite.state !== "answering") {
          busyRetries.delete(id);
          busyExhausted.delete(id);
        }
        return;
      }

      const respondedNow = deps.clock.now();
      let registeredKey: string | null = null;
      const written = await updateApproval(id, item => {
        if (item.state !== "answering" || item.chosen !== expectedChosen) return null;
        const next = deps.logic.applyRespond(item, result, respondedNow);
        if (result.kind === "resolved" && next.state === "answered" && next.chosen === ALLOW_TASK_CHOICE_ID) {
          const key = allowTaskKeyFor(next);
          if (key !== null) {
            registeredKey = key;
            return next;
          }
          registeredKey = null;
          return { ...next, chosen: next.choices.some(c => c.id === "allow") ? "allow" : next.chosen };
        }
        registeredKey = null;
        return next;
      });
      if (!written || !active()) {
        if (active()) {
          const after = findApproval(id);
          if (!after || after.state !== "answering") {
            busyRetries.delete(id);
            busyExhausted.delete(id);
          }
        }
        return;
      }

      if (result.kind === "resolved" && written.state === "answered" && written.chosen === ALLOW_TASK_CHOICE_ID && registeredKey !== null) {
        addJobAutoAllowKey(written.jobId, registeredKey);
      }
      kick(id);
      if (written.state === "answering") {
        if (result.kind === "busy") {
          const retries = (busyRetries.get(id) ?? 0) + 1;
          if (retries <= BUSY_MAX_RETRIES) {
            busyRetries.set(id, retries);
            scheduleRespondIn(id, BUSY_RETRY_MS);
          } else {
            busyRetries.delete(id);
            busyExhausted.add(id);
          }
        } else {
          const delay = Date.parse(written.nextAt) - nowMs();
          scheduleRespondIn(id, Math.max(0, delay));
        }
      } else {
        busyRetries.delete(id);
        busyExhausted.delete(id);
      }
    } catch {
      if (active()) reportDiag("INTERNAL", "approvalCard.respond");
    }
  }

  function startRespond(id: string, defer: boolean): void {
    if (!active() || responding.has(id) || busyExhausted.has(id)) return;
    clearRespondTimer(id);
    const task = runRespond(id, defer).finally(() => {
      if (responding.get(id) === task) responding.delete(id);
    });
    responding.set(id, task);
  }

  function resumeRespond(approval: Approval): void {
    if (!active() || responding.has(approval.id) || respondTimers.has(approval.id) || busyExhausted.has(approval.id)) return;
    const delay = Date.parse(approval.nextAt) - nowMs();
    if (delay > 0) {
      scheduleRespondIn(approval.id, delay);
    } else {
      startRespond(approval.id, false);
    }
  }

  async function accept(approvalId: string, choiceId: string): Promise<CardActionResponse> {
    if (!active()) {
      return { toast: { type: "error", content: deps.logic.staleText() } };
    }
    try {
      if (!findApproval(approvalId)) {
        return { toast: { type: "error", content: deps.logic.staleText() } };
      }
      let transitionedToAnswering = false;
      const updated = await updateApproval(approvalId, current => {
        const allowTaskDowngraded = choiceId === ALLOW_TASK_CHOICE_ID &&
          (clearedJobs.has(current.jobId) || (deps.isJobCurrent !== undefined && !deps.isJobCurrent(current.jobId))) &&
          current.choices.some(item => item.id === "allow");
        const effectiveChoice = allowTaskDowngraded ? "allow" : choiceId;
        const next = deps.logic.markAnswering(current, effectiveChoice);
        transitionedToAnswering = current.state !== "answering" && next.state === "answering";
        return next;
      });
      if (!updated || !active()) {
        return { toast: { type: "error", content: deps.logic.staleText() } };
      }
      const card = renderItem(updated);
      shown.set(approvalId, JSON.stringify(card));
      patchFailures.delete(approvalId);
      if (transitionedToAnswering) {
        busyRetries.delete(approvalId);
        busyExhausted.delete(approvalId);
      }
      if (updated.state === "answering") {
        startRespond(approvalId, true);
      }
      return { card: { type: "raw", data: card } };
    } catch {
      if (active()) reportDiag("INTERNAL", "approvalCard.accept");
      return { toast: { type: "error", content: deps.logic.staleText() } };
    }
  }

  function expiredToast(): CardActionResponse {
    return { toast: { type: "error", content: deps.logic.expiredText ? deps.logic.expiredText() : deps.logic.staleText() } };
  }

  function tooLongToast(): CardActionResponse {
    return { toast: { type: "error", content: deps.logic.tooLongText ? deps.logic.tooLongText() : zhCN.questionAnswerTooLong } };
  }

  async function handleQuestionAction(
    approvalId: string,
    payload: QuestionActionPayload,
    isStillCurrent: () => boolean,
  ): Promise<CardActionResponse> {
    if (!active()) return expiredToast();
    try {
      const initial = findApproval(approvalId);
      if (!initial || initial.state !== "open" || initial.nonce !== payload.nonce || !isStillCurrent()) {
        openWaiters.delete(approvalId);
        return expiredToast();
      }
      if (deps.port.checkPending) {
        let precheck: PendingCheckResult;
        try {
          precheck = await deps.port.checkPending(initial.agentId, initial.requestId, laneAbort.signal);
        } catch {
          precheck = { kind: "unknown" };
        }
        if (!active()) return expiredToast();
        const afterCheck = findApproval(approvalId);
        if (!afterCheck || !isStillCurrent()) {
          openWaiters.delete(approvalId);
          return expiredToast();
        }
        if (afterCheck.state === "answering" || afterCheck.state === "answered") {
          return { card: { type: "raw", data: renderItem(afterCheck) } };
        }
        if (afterCheck.state !== "open" || afterCheck.nonce !== payload.nonce) {
          if (afterCheck.state !== "open") openWaiters.delete(approvalId);
          return afterCheck.state === "elsewhere"
            ? { ...expiredToast(), card: { type: "raw", data: renderItem(afterCheck) } }
            : expiredToast();
        }
        const expiredByTime = precheck.kind === "pending" && typeof precheck.request.expiresAt === "string" &&
          Number.isFinite(Date.parse(precheck.request.expiresAt)) && Date.parse(precheck.request.expiresAt) <= nowMs();
        if (precheck.kind === "gone" || expiredByTime) {
          openWaiters.delete(approvalId);
          questionDrafts.delete(approvalId);
          const marked = await updateApproval(approvalId, current =>
            current.state === "open" ? { ...current, state: "elsewhere", note: null } : null,
          );
          const view = marked ?? findApproval(approvalId);
          if (view && active()) {
            const card = renderItem(view);
            shown.set(approvalId, JSON.stringify(card));
            return { ...expiredToast(), card: { type: "raw", data: card } };
          }
          return expiredToast();
        }
        if (precheck.kind === "pending" && usesQuestionCardRequest(precheck.request)) {
          rememberQuestions(approvalId, precheck.request.questions);
        }
      }

      const latest = findApproval(approvalId);
      if (!latest || !isStillCurrent()) {
        openWaiters.delete(approvalId);
        return expiredToast();
      }
      if (latest.state === "answering" || latest.state === "answered") {
        return { card: { type: "raw", data: renderItem(latest) } };
      }
      if (latest.state !== "open" || latest.nonce !== payload.nonce) {
        if (latest.state !== "open") openWaiters.delete(approvalId);
        return expiredToast();
      }

      const questions = questionDefs.get(approvalId);
      if (!questions) return expiredToast();

      // Restore original group thread anchor carried in callback value after plugin restart.
      if (!deps.threadOf?.(latest.jobId) && payload.thread) {
        rememberThreadAnchor(approvalId, { ...payload.thread, cardMessageId: latest.messageId });
      }

      const transition = advanceQuestionFlow(questions, payload);
      if (transition.kind === "invalid") return expiredToast();
      if (transition.kind === "empty_multi") {
        return { toast: { type: "error", content: deps.logic.selectAtLeastOneText ? deps.logic.selectAtLeastOneText() : zhCN.questionSelectAtLeastOne } };
      }
      if (transition.kind === "update") {
        if (payload.op === "restart") {
          let rotated = false;
          const rotatedApproval = await updateApproval(approvalId, current => {
            if (!isStillCurrent() || current.state !== "open" || current.nonce !== payload.nonce) return null;
            rotated = true;
            return { ...current, nonce: advanceQuestionNonce(current.nonce), note: null };
          });
          if (!active()) return expiredToast();
          if (!rotatedApproval || !rotated) {
            const after = findApproval(approvalId);
            if (after && (after.state === "answering" || after.state === "answered")) {
              return { card: { type: "raw", data: renderItem(after) } };
            }
            return expiredToast();
          }
          questionDrafts.set(approvalId, []);
          syncOpenWaiter(rotatedApproval, questions, []);
          const card = renderItem(rotatedApproval);
          shown.set(approvalId, JSON.stringify(card));
          patchFailures.delete(approvalId);
          return { card: { type: "raw", data: card } };
        }
        const sized = fitsCardSize(latest, questions, transition.answers);
        if (!sized.fits) return tooLongToast();
        questionDrafts.set(approvalId, transition.answers);
        syncOpenWaiter(latest, questions, transition.answers);
        shown.set(approvalId, JSON.stringify(sized.card));
        patchFailures.delete(approvalId);
        return { card: { type: "raw", data: sized.card } };
      }

      // transition.kind === "submit": atomically verify nonce + claim open -> answering inside WriteChain.
      let transitioned = false;
      const updated = await updateApproval(approvalId, current => {
        if (!isStillCurrent() || current.state !== "open" || current.nonce !== payload.nonce) return null;
        transitioned = true;
        return {
          ...current,
          choices: [{
            id: QUESTION_SUBMIT_CHOICE_ID,
            label: transition.summaryLabel,
            reply: transition.reply as Record<string, unknown>,
          }],
          chosen: QUESTION_SUBMIT_CHOICE_ID,
          state: "answering",
          note: null,
          attempts: 0,
        };
      });
      if (!active()) return expiredToast();
      if (!updated || !transitioned) {
        const after = findApproval(approvalId);
        if (after && (after.state === "answering" || after.state === "answered")) {
          return { card: { type: "raw", data: renderItem(after) } };
        }
        return expiredToast();
      }
      openWaiters.delete(approvalId);
      questionDrafts.set(approvalId, transition.answers);
      const card = renderItem(updated);
      shown.set(approvalId, JSON.stringify(card));
      patchFailures.delete(approvalId);
      busyRetries.delete(approvalId);
      busyExhausted.delete(approvalId);
      startRespond(approvalId, true);
      return { card: { type: "raw", data: card } };
    } catch {
      if (active()) reportDiag("INTERNAL", "approvalCard.questionAction");
      return expiredToast();
    }
  }

  function matchOpenQuestion(input: {
    message: NormalizedMessage;
    text: string;
    botOpenId: string | null;
    hasInlineMedia?: boolean;
    isCurrent: (approval: Approval) => boolean;
  }): OpenQuestionMatch | null {
    if (!active() || openWaiters.size === 0) return null;
    for (const [id, waiter] of openWaiters) {
      const approval = findApproval(id);
      if (!approval || approval.state !== "open" || approval.nonce !== waiter.nonce || !input.isCurrent(approval)) {
        openWaiters.delete(id);
        continue;
      }
      const answer = matchesOpenQuestionMessage(waiter, input.message, input.text, input.botOpenId, input.hasInlineMedia);
      if (answer !== null) {
        return { approvalId: id, stepIndex: waiter.stepIndex, answer };
      }
    }
    return null;
  }

  function applyOpenQuestionAnswer(match: OpenQuestionMatch): OpenQuestionApplyResult {
    if (!active()) return "missed";
    const waiter = openWaiters.get(match.approvalId);
    if (!waiter || waiter.stepIndex !== match.stepIndex) return "missed";
    const approval = findApproval(match.approvalId);
    const questions = questionDefs.get(match.approvalId);
    if (!approval || approval.state !== "open" || approval.nonce !== waiter.nonce || !questions) {
      openWaiters.delete(match.approvalId);
      return "missed";
    }
    if (isOpenAnswerTooLong(match.answer)) {
      return "too_long";
    }
    const nextAnswers: EncodedAnswer[] = [...waiter.answers, match.answer];
    const sized = fitsCardSize(approval, questions, nextAnswers);
    if (!sized.fits) {
      return "too_long";
    }
    questionDrafts.set(match.approvalId, nextAnswers);
    syncOpenWaiter(approval, questions, nextAnswers);
    kick(match.approvalId);
    return "applied";
  }

  async function reconcile(agentId: string, pendingIds: string[]): Promise<void> {
    if (!active()) return;
    const changed: string[] = [];
    const leftAnswering: string[] = [];
    const leftOpen: string[] = [];
    await deps.store.update(draft => {
      if (!active()) return;
      const before = new Map(draft.approvals.map(item => [item.id, item.state]));
      const next = deps.logic.reconcile(draft.approvals, agentId, pendingIds);
      draft.approvals = next;
      changed.length = 0;
      leftAnswering.length = 0;
      leftOpen.length = 0;
      const nextById = new Map(next.map(item => [item.id, item.state]));
      for (const item of next) {
        if (before.get(item.id) !== item.state) changed.push(item.id);
      }
      for (const [id, prevState] of before) {
        if (prevState === "answering" && nextById.get(id) !== "answering") {
          leftAnswering.push(id);
        }
        if (prevState === "open" && nextById.get(id) !== "open") {
          leftOpen.push(id);
        }
      }
    });
    if (!active()) return;
    for (const id of leftOpen) openWaiters.delete(id);
    for (const id of leftAnswering) {
      clearRespondTimer(id);
      busyRetries.delete(id);
      busyExhausted.delete(id);
    }
    for (const id of changed) kick(id);
  }

  function resume(): void {
    if (!active()) return;
    for (const approval of deps.store.get().approvals) {
      if (approval.state === "sending" || approval.state === "open") {
        kick(approval.id);
      } else if (approval.state === "answering") {
        resumeRespond(approval);
      }
    }
  }

  function stop(): Promise<void> {
    if (stopping) return stopping;
    stopped = true;
    if (kickTimer !== undefined) {
      deps.clock.clearTimeout(kickTimer);
      kickTimer = undefined;
    }
    for (const timer of waitTimers.values()) deps.clock.clearTimeout(timer);
    waitTimers.clear();
    for (const timer of respondTimers.values()) deps.clock.clearTimeout(timer);
    respondTimers.clear();
    queue.clear();
    busyRetries.clear();
    busyExhausted.clear();
    jobAutoAllow.clear();
    clearedJobs.clear();
    requestMeta.clear();
    questionDefs.clear();
    questionDrafts.clear();
    questionThreads.clear();
    openWaiters.clear();
    autoAllowInflight.clear();
    laneAbort.abort();
    const inflight: Promise<unknown>[] = [...responding.values()];
    if (running) inflight.push(running);
    stopping = Promise.allSettled(inflight).then(() => undefined);
    return stopping;
  }

  return {
    kick,
    accept,
    reconcile,
    resume,
    stop,
    rememberMeta,
    metaOf,
    rememberQuestions,
    questionsOf,
    renderCard: renderItem,
    clearOpenWaiter,
    handleQuestionAction,
    matchOpenQuestion,
    applyOpenQuestionAnswer,
    tryAutoAllow,
    filterAutoAllow,
    clearJob,
    clearAllAutoAllow,
  };
}
