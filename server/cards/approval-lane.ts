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
import type { CardActionResponse, PermissionReply, PermissionRequest, RespondResult, SendResult } from "../core/types.ts";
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

// F5a functions, injected so this lane stays decoupled from i18n selection.
export interface ApprovalLogic {
  render(approval: Approval, meta?: ApprovalViewMeta): object; // = renderApprovalCard(approval, texts, meta)
  markSent(approval: Approval, result: SendResult, now: string): Approval;
  markAnswering(approval: Approval, choiceId: string): Approval;
  applyRespond(approval: Approval, result: RespondResult, now: string): Approval;
  reconcile(approvals: Approval[], agentId: string, pendingIds: string[]): Approval[];
  staleText(): string; // = texts.approvalStale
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

  function renderItem(approval: Approval): object {
    return deps.logic.render(approval, requestMeta.get(approval.id));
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

  function markJobCleared(jobId: string): void {
    if (clearedJobs.size >= CLEARED_JOBS_MAX) {
      const oldest = clearedJobs.values().next().value;
      if (oldest !== undefined) clearedJobs.delete(oldest);
    }
    clearedJobs.add(jobId);
  }

  function clearJob(jobId: string): void {
    jobAutoAllow.delete(jobId);
    markJobCleared(jobId);
  }

  function clearAllAutoAllow(): void {
    for (const jobId of jobAutoAllow.keys()) markJobCleared(jobId);
    jobAutoAllow.clear();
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
    const initialWant = JSON.stringify(renderItem(initial));
    if (shown.get(id) === initialWant) return;

    await deps.gate.wait(laneAbort.signal);

    // Stay synchronous from the final snapshot read into patchCard.
    if (!active()) return;
    const latest = findApproval(id);
    if (!latest || latest.state === "sending" || latest.messageId === null) return;
    const card = renderItem(latest);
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

  async function reconcile(agentId: string, pendingIds: string[]): Promise<void> {
    if (!active()) return;
    const changed: string[] = [];
    const leftAnswering: string[] = [];
    await deps.store.update(draft => {
      if (!active()) return;
      const before = new Map(draft.approvals.map(item => [item.id, item.state]));
      const next = deps.logic.reconcile(draft.approvals, agentId, pendingIds);
      draft.approvals = next;
      changed.length = 0;
      leftAnswering.length = 0;
      const nextById = new Map(next.map(item => [item.id, item.state]));
      for (const item of next) {
        if (before.get(item.id) !== item.state) changed.push(item.id);
      }
      for (const [id, prevState] of before) {
        if (prevState === "answering" && nextById.get(id) !== "answering") {
          leftAnswering.push(id);
        }
      }
    });
    if (!active()) return;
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
    tryAutoAllow,
    filterAutoAllow,
    clearJob,
    clearAllAutoAllow,
  };
}
