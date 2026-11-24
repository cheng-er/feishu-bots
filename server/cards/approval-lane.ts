import type { Approval } from "../../shared/state.ts";
import type { ErrorCode } from "../core/errors.ts";
import type { CardActionResponse, PermissionReply, RespondResult, SendResult } from "../core/types.ts";
import { logDiagnostic } from "../diag/log.ts";
import type { TimerClock } from "../paseo/deadline.ts";
import type { StateStore } from "../store/state-store.ts";

export interface ApprovalChannel {
  sendCard(chatId: string, card: object, uuid: string): Promise<SendResult>;
  patchCard(messageId: string, card: object): Promise<SendResult>;
}

export interface ApprovalPort {
  respondPermission(agentId: string, requestId: string, reply: PermissionReply, signal?: AbortSignal): Promise<RespondResult>;
}

export interface RateGate {
  wait(signal: AbortSignal): Promise<void>;
}

// F5a functions, injected so this lane does not import server/core/approval.ts directly.
export interface ApprovalLogic {
  render(approval: Approval): object; // = renderApprovalCard(approval, texts)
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
  onDropped?(approval: Approval): void;
}

export const APPROVAL_PATCH_MAX_FAILURES = 3;

const DIAG_COOLDOWN_MS = 300_000;
const PATCH_RETRY_BASE_MS = 1000;
const BUSY_RETRY_MS = 2000;
const BUSY_MAX_RETRIES = 5;

/** Serial lane that sends and patches approval cards and forwards responses to Paseo. */
export function createApprovalLane(deps: ApprovalLaneDeps): {
  kick(approvalId: string): void;
  accept(approvalId: string, choiceId: string): Promise<CardActionResponse>;
  reconcile(agentId: string, pendingIds: string[]): Promise<void>;
  resume(): void;
  stop(): Promise<void>;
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
    const card = deps.logic.render(latest);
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
      shown.set(id, JSON.stringify(deps.logic.render(written)));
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
    const initialWant = JSON.stringify(deps.logic.render(initial));
    if (shown.get(id) === initialWant) return;

    await deps.gate.wait(laneAbort.signal);

    // Stay synchronous from the final snapshot read into patchCard.
    if (!active()) return;
    const latest = findApproval(id);
    if (!latest || latest.state === "sending" || latest.messageId === null) return;
    const card = deps.logic.render(latest);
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
      const written = await updateApproval(id, item =>
        item.state === "answering" && item.chosen === expectedChosen
          ? deps.logic.applyRespond(item, result, respondedNow)
          : null,
      );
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
        const next = deps.logic.markAnswering(current, choiceId);
        transitionedToAnswering = current.state !== "answering" && next.state === "answering";
        return next;
      });
      if (!updated || !active()) {
        return { toast: { type: "error", content: deps.logic.staleText() } };
      }
      const card = deps.logic.render(updated);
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
    laneAbort.abort();
    const inflight: Promise<unknown>[] = [...responding.values()];
    if (running) inflight.push(running);
    stopping = Promise.allSettled(inflight).then(() => undefined);
    return stopping;
  }

  return { kick, accept, reconcile, resume, stop };
}
