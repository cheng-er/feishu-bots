import { en } from "../../shared/i18n/en.ts";
import { zhCN } from "../../shared/i18n/zh-CN.ts";
import type { Approval, Binding, GroupStatusBindingKey, GroupStatusReply, Job, PluginState } from "../../shared/state.ts";
import { cardTime } from "../core/status-card.ts";
import type { SendResult } from "../core/types.ts";
import { logDiagnostic } from "../diag/log.ts";
import type { TimerClock } from "../paseo/deadline.ts";

// One summary per bound chat in this window; repeated requests stay local.
export const STATUS_RATE_LIMIT_MS = 10_000;
// A single read-only refresh may delay the summary by at most this long.
export const STATUS_REFRESH_TIMEOUT_MS = 2_000;
// Answered status queries are kept apart from the shared seen ring.
export const STATUS_REPLY_LIMIT = 200;
export const STATUS_REPLY_TTL_MS = 86_400_000;

const TIMEOUT = Symbol("status-refresh-timeout");
const ACTIVE_APPROVAL_STATES = new Set<Approval["state"]>(["sending", "open", "answering"]);

export type GroupStatusTexts = {
  groupStatus: string;
  groupStatusConnection: string;
  groupStatusConnected: string;
  groupStatusConnecting: string;
  groupStatusDisconnected: string;
  groupStatusUnknown: string;
  groupStatusTurn: string;
  groupStatusTurnActive: string;
  groupStatusTurnIdle: string;
  groupStatusApprovals: string;
  groupStatusSending: string;
  groupStatusPending: string;
  groupStatusLastReply: string;
  groupStatusNever: string;
  groupStatusSampledAt: string;
};

export type StatusConnection = "connected" | "connecting" | "disconnected" | "unknown";
export type GroupStatusTurn = { kind: "active"; startedAt: string } | { kind: "idle" } | { kind: "unknown" };
export type GroupStatusLastReply = { kind: "at"; at: string } | { kind: "never" } | { kind: "unknown" };

export type GroupStatusLocal = {
  approvals: number | null;
  sending: number | null;
  pending: number | null;
  lastReply: GroupStatusLastReply;
  activeStartedAt: string | null;
};

export type GroupStatusFacts = {
  connection: StatusConnection;
  turn: GroupStatusTurn;
  approvals: number | null;
  sending: number | null;
  pending: number | null;
  lastReply: GroupStatusLastReply;
  sampledAt: string;
};

export type GroupStatusRequest = {
  scope: GroupStatusScope;
  messageId: string;
  send: (text: string, key: string) => Promise<SendResult>;
};

export type GroupStatusScope = {
  appId: string;
  chatId: string;
  agentId: string;
  ownerOpenId: string;
  boundAt: string;
  generation: number;
  signal: AbortSignal;
};

export type GroupStatusLive = {
  appId: string | null;
  generation: number;
  signal: AbortSignal;
  binding: Pick<Binding, "agentId" | "ownerOpenId" | "boundAt"> | null;
};

// One synchronous comparison of everything captured when the request was accepted.
export function matchesGroupStatusScope(scope: GroupStatusScope, live: GroupStatusLive): boolean {
  return live.appId === scope.appId && live.generation === scope.generation &&
    live.signal === scope.signal && !scope.signal.aborted && !live.signal.aborted &&
    live.binding !== null && live.binding.agentId === scope.agentId &&
    live.binding.ownerOpenId === scope.ownerOpenId && live.binding.boundAt === scope.boundAt;
}

export type GroupStatusAuth = "allowed" | "migrate" | "denied";

function sameBindingKey(row: GroupStatusBindingKey, binding: Pick<Binding, "chatId" | "agentId" | "ownerOpenId" | "boundAt">) {
  return row.chatId === binding.chatId && row.agentId === binding.agentId &&
    row.ownerOpenId === binding.ownerOpenId && row.boundAt === binding.boundAt;
}

export function groupStatusBindingKey(binding: Pick<Binding, "chatId" | "agentId" | "ownerOpenId" | "boundAt">):
  GroupStatusBindingKey {
  return { chatId: binding.chatId, agentId: binding.agentId, ownerOpenId: binding.ownerOpenId, boundAt: binding.boundAt };
}

export function isGroupStatusRevoked(revoked: readonly GroupStatusBindingKey[],
  binding: Pick<Binding, "chatId" | "agentId" | "ownerOpenId" | "boundAt">): boolean {
  return revoked.some(row => sameBindingKey(row, binding));
}

// Exact app and binding identity, never a time ordering: no anchor means the first run migrates.
export function groupStatusAuth(state: PluginState, appId: string, binding: Binding): GroupStatusAuth {
  if (state.groupStatusAppCleared === true) return "denied";
  const anchor = state.groupStatusAppAnchor;
  if (anchor === undefined) return "migrate";
  if (anchor !== appId) return "denied";
  return isGroupStatusRevoked(state.groupStatusRevoked ?? [], binding) ? "denied" : "allowed";
}

export function hasGroupStatusReply(replies: readonly GroupStatusReply[], appId: string, messageId: string,
  now: string): boolean {
  const at = millis(now);
  if (!Number.isFinite(at)) return false;
  return replies.some(reply => reply.appId === appId && reply.messageId === messageId &&
    Number.isFinite(millis(reply.repliedAt)) && at - millis(reply.repliedAt) < STATUS_REPLY_TTL_MS);
}

export function rememberGroupStatusReply(replies: readonly GroupStatusReply[],
  entry: { appId: string; messageId: string }, now: string): GroupStatusReply[] {
  const at = millis(now);
  const cutoff = Number.isFinite(at) ? at - STATUS_REPLY_TTL_MS : -Infinity;
  const kept = replies.filter(reply =>
    !(reply.appId === entry.appId && reply.messageId === entry.messageId) &&
    Number.isFinite(millis(reply.repliedAt)) && millis(reply.repliedAt) > cutoff);
  kept.push({ appId: entry.appId, messageId: entry.messageId, repliedAt: now });
  kept.sort((left, right) => millis(left.repliedAt) - millis(right.repliedAt));
  return kept.slice(Math.max(0, kept.length - STATUS_REPLY_LIMIT));
}

// The command words live with the other user-facing text; either dictionary token is accepted.
export function isGroupStatusCommand(text: string): boolean {
  const command = text.trim();
  return command === zhCN.groupStatusCommand || command.toLowerCase() === en.groupStatusCommand.toLowerCase();
}

// Monotonic milliseconds; the previous accepted request for the same chat starts the window.
export function createStatusGate(now: () => number, windowMs = STATUS_RATE_LIMIT_MS) {
  const last = new Map<string, number>();
  return {
    allow(chatId: string): boolean {
      const time = now();
      const previous = last.get(chatId);
      if (previous !== undefined && time - previous < windowMs) return false;
      last.set(chatId, time);
      if (last.size > 500) last.delete(last.keys().next().value!);
      return true;
    },
  };
}

function millis(iso: string): number {
  return Date.parse(iso);
}

function newer(left: string, right: string): boolean {
  return millis(left) > millis(right);
}

// Own time format: HH:mm uses the status-card helper, sampling adds seconds with the same options.
function hhmm(iso: string, timeZone?: string): string | null {
  try {
    return cardTime(iso, timeZone);
  } catch {
    return null;
  }
}

function hhmmss(iso: string, timeZone?: string): string | null {
  const value = millis(iso);
  if (!Number.isFinite(value)) return null;
  return new Intl.DateTimeFormat("en-GB", {
    timeZone, hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
  }).format(value);
}

function phrase(template: string, value: string): string {
  return template.replace("{{value}}", () => value);
}

// Everything here comes from the persisted local state for one chat. Null numbers mean unknown.
export function readGroupStatusLocal(state: PluginState | null, chatId: string): GroupStatusLocal {
  if (state === null) {
    return { approvals: null, sending: null, pending: null, lastReply: { kind: "unknown" }, activeStartedAt: null };
  }
  let approvals = 0;
  let sending = 0;
  let pending = 0;
  let delivered = false;
  let lastAt: string | null = null;
  let lastMs = -Infinity;
  let missingTime = false;
  let active: Job | null = null;
  for (const job of state.jobs) {
    if (job.chatId !== chatId) continue;
    if (job.dispatch === "pending" || job.dispatch === "sending") pending += 1;
    if (job.reply?.state === "pending") sending += 1;
    if (job.reply?.state === "sent") {
      delivered = true;
      const at = job.card?.shown?.endedAt ?? null;
      const atMs = at === null ? NaN : millis(at);
      if (Number.isFinite(atMs)) {
        if (atMs > lastMs) { lastMs = atMs; lastAt = at; }
      } else {
        // No final time: it may have been delivered after the latest known time.
        missingTime = true;
      }
    }
    if (job.dispatch === "sent" && job.reply === null && (active === null || newer(job.createdAt, active.createdAt))) {
      active = job;
    }
  }
  for (const approval of state.approvals) {
    if (approval.chatId === chatId && ACTIVE_APPROVAL_STATES.has(approval.state)) approvals += 1;
  }
  // reply has no confirmedAt field; the greatest final status-card time is the only delivery evidence.
  const lastReply: GroupStatusLastReply = !delivered ? { kind: "never" } :
    missingTime || lastAt === null ? { kind: "unknown" } : { kind: "at", at: lastAt };
  return { approvals, sending, pending, lastReply, activeStartedAt: active?.createdAt ?? null };
}

export function renderGroupStatus(facts: GroupStatusFacts, texts: GroupStatusTexts, timeZone?: string): string {
  const unknown = texts.groupStatusUnknown;
  const connection = facts.connection === "connected" ? texts.groupStatusConnected :
    facts.connection === "connecting" ? texts.groupStatusConnecting :
    facts.connection === "disconnected" ? texts.groupStatusDisconnected : unknown;
  const turnValue = facts.turn;
  const turn = turnValue.kind === "idle" ? texts.groupStatusTurnIdle :
    turnValue.kind === "active"
      ? texts.groupStatusTurnActive.replace("{{time}}", () => hhmm(turnValue.startedAt, timeZone) ?? unknown)
      : unknown;
  const count = (value: number | null) => value === null ? unknown : String(value);
  const lastReply = facts.lastReply.kind === "never" ? texts.groupStatusNever :
    facts.lastReply.kind === "at" ? (hhmm(facts.lastReply.at, timeZone) ?? unknown) : unknown;
  const sampled = hhmmss(facts.sampledAt, timeZone) ?? unknown;
  return [
    texts.groupStatus,
    phrase(texts.groupStatusConnection, connection),
    phrase(texts.groupStatusTurn, turn),
    phrase(texts.groupStatusApprovals, count(facts.approvals)),
    phrase(texts.groupStatusSending, count(facts.sending)),
    phrase(texts.groupStatusPending, count(facts.pending)),
    phrase(texts.groupStatusLastReply, lastReply),
    phrase(texts.groupStatusSampledAt, sampled),
  ].join("\n");
}

export type GroupStatusDeps = {
  now: () => number;
  clock: TimerClock & { now(): string };
  active: () => boolean;
  connection: () => StatusConnection;
  refresh: (agentId: string) => Promise<{ busy: boolean } | null>;
  state: () => PluginState | null;
  texts: () => GroupStatusTexts;
  timeZone?: string;
  verify: (scope: GroupStatusScope) => boolean;
};

// Resolves with the timeout sentinel instead of rejecting; late settlements and cleanup failures are contained.
function limit<T>(operation: Promise<T>, ms: number, clock: TimerClock): Promise<T | typeof TIMEOUT> {
  return new Promise(resolve => {
    let settled = false;
    const settle = (value: T | typeof TIMEOUT) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    const timer = clock.setTimeout(() => settle(TIMEOUT), ms);
    const clear = () => {
      try {
        clock.clearTimeout(timer);
      } catch {
        // Cleanup runs after the main result; its failure must not escape.
      }
    };
    operation.then(
      value => { settle(value); clear(); },
      () => { settle(TIMEOUT); clear(); },
    );
  });
}

async function readTurn(deps: GroupStatusDeps, connection: StatusConnection, agentId: string,
  activeStartedAt: string | null): Promise<GroupStatusTurn> {
  if (connection !== "connected") return { kind: "unknown" };
  let operation: Promise<{ busy: boolean } | null>;
  try {
    operation = deps.refresh(agentId);
  } catch {
    return { kind: "unknown" };
  }
  const result = await limit(operation, STATUS_REFRESH_TIMEOUT_MS, deps.clock);
  if (result === TIMEOUT || result === null) return { kind: "unknown" };
  if (!result.busy) return { kind: "idle" };
  return activeStartedAt === null ? { kind: "unknown" } : { kind: "active", startedAt: activeStartedAt };
}

function report(result: SendResult) {
  switch (result.kind) {
    case "sent": return;
    case "rate_limited": logDiagnostic("FEISHU_RATE_LIMIT", { operation: "status" }); return;
    case "rejected": logDiagnostic("FEISHU_REJECTED", { operation: "status" }); return;
    default: logDiagnostic("SEND_UNCERTAIN", { operation: "status" });
  }
}

export function createGroupStatus(deps: GroupStatusDeps) {
  const gate = createStatusGate(deps.now);
  async function run(request: GroupStatusRequest): Promise<void> {
    try {
      if (!deps.active()) return;
      const { scope } = request;
      const local = readGroupStatusLocal(deps.state(), scope.chatId);
      const connection = deps.connection();
      const turn = await readTurn(deps, connection, scope.agentId, local.activeStartedAt);
      const text = renderGroupStatus({
        connection, turn,
        approvals: local.approvals, sending: local.sending, pending: local.pending,
        lastReply: local.lastReply, sampledAt: deps.clock.now(),
      }, deps.texts(), deps.timeZone);
      // One synchronous recheck immediately before the send: app, binding owner/boundAt, generation and signal.
      if (!deps.active() || !deps.verify(scope)) {
        logDiagnostic("G_NOT_AUTHORIZED", { operation: "status.stale" });
        return;
      }
      report(await request.send(text, "status:" + request.messageId));
    } catch {
      logDiagnostic("INTERNAL", { operation: "status" });
    }
  }
  return { allow: gate.allow, run };
}
