import type { PaseoApi } from "@getpaseo/client";
import { UserFacingError } from "../core/errors.ts";
import type { AgentProgress, PermissionDetailType, PermissionReply, PermissionRequest, ProgressStep, RespondResult, ToolStepAction, TurnCursor, TurnEnd, TurnItem, TurnRead } from "../core/types.ts";
import type { UploadedFileRef } from "../../shared/state.ts";
import { within, wait, type TimerClock } from "./deadline.ts";
import type { QuestionObservation, RunningQuestion } from "../core/question-fallback.ts";

type Cursor = { epoch: string; seq: number };
type TimelineEntry = Awaited<ReturnType<ReturnType<PaseoApi["agents"]["ref"]>["timeline"]["refetch"]>>["entries"][number];
type Outcome = { kind: "reply"; text: string } | { kind: "pending" }
  | { kind: "attention"; reason: "permission" | "error" | "unmatched" | "interrupted" };
export type StopTurnOrigin = { kind: "ours"; turnId: string } | { kind: "other" } | { kind: "unknown" };
type TurnObservation = { release(): void; settleBufferedEnd(): Promise<void> | undefined };

const PROGRESS_MAX_PAGES = 20;
const READ_TURN_MAX_PAGES = 5;
const TURN_LOOKUP_MAX_PAGES = 20;
const PERMISSION_RESPONSE_TIMEOUT_MS = 15000;

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null ? value as Record<string, unknown> : undefined;
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

const DETAIL_TYPES = new Set<PermissionDetailType>(["shell", "read", "edit", "write", "search", "fetch"]);
function detailText(value: unknown): unknown {
  const detail = record(value);
  switch (detail?.type) {
    case "shell": return detail.command;
    case "read":
    case "edit":
    case "write": return detail.filePath;
    case "search": return detail.query;
    case "fetch": return detail.url;
    case "plain_text": return detail.text;
  }
}

function permissionDetail(detail: unknown, input: Record<string, unknown> | undefined): string | null {
  const text = nonEmptyString(detailText(detail));
  if (text !== null) return text;
  if (!input) return null;
  try {
    return JSON.stringify(input)?.slice(0, 1500) ?? null;
  } catch {
    return null;
  }
}

function normalizePermission(value: unknown): PermissionRequest | null {
  const request = record(value);
  if (!request) return null;
  const requestId = nonEmptyString(request.id);
  if (requestId === null) return null;
  const { kind, name, title, description, detail, metadata, actions, input: rawInput } = request;
  const detailRec = record(detail), rawType = detailRec?.type;
  const detailType: PermissionDetailType | null = typeof rawType === "string" && DETAIL_TYPES.has(rawType as PermissionDetailType) ? rawType as PermissionDetailType : null;
  const detailCwd = detailType === "shell" ? nonEmptyString(detailRec?.cwd) : null;
  const input = Array.isArray(rawInput) ? undefined : record(rawInput);
  const targetPath = detailType === "read" || detailType === "edit" || detailType === "write" ? nonEmptyString(detailRec?.filePath) : undefined;
  const command = detailType === "shell" ? nonEmptyString(detailRec?.command) : undefined;
  const expiresAt = nonEmptyString(request.expiresAt) ?? nonEmptyString(record(metadata)?.expiresAt);
  const normalizedActions: PermissionRequest["actions"] = [];
  if (Array.isArray(actions)) {
    for (const value of actions) {
      const action = record(value);
      if (!action) continue;
      const { id, label, behavior } = action;
      if (typeof id === "string" && typeof label === "string" && (behavior === "allow" || behavior === "deny")) {
        normalizedActions.push({ id, label, behavior });
      }
    }
  }
  const questions: PermissionRequest["questions"] = [];
  if (Array.isArray(input?.questions)) {
    for (const value of input.questions) {
      const item = record(value);
      if (!item || typeof item.question !== "string" || !item.question) continue;
      const options: string[] = [];
      if (Array.isArray(item.options)) {
        for (const option of item.options) {
          const label = typeof option === "string" ? option : record(option)?.label;
          if (typeof label === "string") options.push(label);
        }
      }
      questions.push({ header: nonEmptyString(item.header), question: item.question, options, multiSelect: item.multiSelect === true });
    }
  }
  return {
    requestId, kind: kind === "tool" || kind === "plan" || kind === "question" ? kind : "other",
    name: typeof name === "string" ? name : "", title: nonEmptyString(title), description: nonEmptyString(description),
    detail: permissionDetail(detail, input), detailType, ...(targetPath !== undefined ? { targetPath } : {}), ...(command !== undefined ? { command } : {}),
    toolName: nonEmptyString(name) ?? nonEmptyString(detailRec?.toolName), ...(detailCwd !== null ? { cwd: detailCwd } : {}), ...(expiresAt !== null ? { expiresAt } : {}), planText: nonEmptyString(record(metadata)?.planText), actions: normalizedActions, questions,
  };
}

const connectionCodes = new Set(["PASEO_UNAVAILABLE", "DAEMON_CONNECTION_LOST", "DAEMON_REQUEST_TIMEOUT",
  "ECONNRESET", "ECONNREFUSED", "ETIMEDOUT", "EPIPE"]);

export function isConnectionError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const code = (error as NodeJS.ErrnoException).code;
  return connectionCodes.has(code ?? "") || connectionCodes.has(error.message) ||
    error.message.startsWith("Timeout waiting for message") || error.message.startsWith("Transport not connected") ||
    error.message === "Daemon client closed";
}

export interface AgentPort {
  receiptsSupported(): Promise<boolean>;
  snapshot(agentId: string, signal?: AbortSignal): Promise<{ archived: boolean; busy: boolean } | null>;
  agentInfo(agentId: string, signal?: AbortSignal): Promise<{ archived: boolean; cwd: string | null; isLocal?: boolean } | null>;
  tail(agentId: string, signal?: AbortSignal): Promise<Cursor>;
  submitted(agentId: string, after: Cursor, requestKey: string, signal?: AbortSignal): Promise<"found" | "absent" | "unknown">;
  send(
    agentId: string,
    text: string,
    requestKey: string,
    signal?: AbortSignal,
    attachments?: readonly UploadedFileRef[],
    behavior?: "interrupt" | "queue",
  ): Promise<"accepted" | "duplicate" | "uncertain">;
  observeTurn?(agentId: string, after: Cursor, requestKey: string, alreadySent: boolean,
    onEnd: (outcome: TurnEnd) => void, signal: AbortSignal, onLost: () => void): Promise<TurnObservation | undefined>;
  completedReply?(agentId: string, after: Cursor, requestKey: string, signal?: AbortSignal): Promise<Outcome>;
  // G3: hands a prompt to another agent on this host. Omitting activeTurnBehavior is
  // the 0.17.4 agent-source queue; the 0.16.2 types accept the same call shape.
  // beforeSend runs synchronously at the dispatch boundary; false means no request.
  transfer?(agentId: string, text: string, requestKey: string, sourceAgentId: string,
    beforeSend: () => boolean, signal?: AbortSignal, onRefusal?: (reason: string) => void):
    Promise<"accepted" | "duplicate" | "uncertain" | "rejected" | "cancelled_before_send">;
  progress(agentId: string, after: Cursor, requestKey: string, signal?: AbortSignal): Promise<AgentProgress>;
  readTurn(agentId: string, cursor: TurnCursor, requestKey: string, signal?: AbortSignal): Promise<TurnRead>;
  permissions(agentId: string, signal?: AbortSignal): Promise<PermissionRequest[]>;
  // P022-B4: the same read, also counting pending entries that could not be read (no usable id).
  // Optional so older stubs keep working; callers must treat its absence as "unknown".
  permissionsRead?(agentId: string, signal?: AbortSignal): Promise<{ requests: PermissionRequest[]; unreadable: number }>;
  respondPermission(agentId: string, requestId: string, reply: PermissionReply, signal?: AbortSignal): Promise<RespondResult>;
  finalReply(agentId: string, after: Cursor, requestKey: string, timeoutMs: number, signal?: AbortSignal): Promise<Outcome>;
  // G2: stop needs a fresh active-turn id and the turn id of a recorded request.
  stopSnapshot?(agentId: string, signal?: AbortSignal): Promise<{ archived: boolean; busy: boolean; activeTurnId: string | null } | null>;
  turnOf?(agentId: string, after: Cursor, requestKey: string, signal?: AbortSignal): Promise<string | null>;
  turnOrigin?(agentId: string, after: Cursor, requestKey: string, signal?: AbortSignal): Promise<StopTurnOrigin>;
  cancelAgent?(agentId: string, signal?: AbortSignal): Promise<void>;
  questionFallback?(agentId: string, after: Cursor, requestKey: string, confirm: boolean, signal: AbortSignal): Promise<QuestionObservation>;
}

export function createAgentPort(conn: {
  api: PaseoApi;
  receiptsSupported(): boolean;
  cancelAgent?(agentId: string): Promise<void>;
  respondAndWait?(agentId: string, requestId: string, response: PermissionReply, timeoutMs: number): Promise<unknown>;
}, opts?: { callTimeoutMs?: number; clock?: TimerClock }): AgentPort {
  const ref = (id: string) => conn.api.agents.ref(id);
  // Unreadable entries are skipped for approval cards but counted, so a waiting view is never lost to them.
  async function readPermissions(id: string, signal?: AbortSignal): Promise<{ requests: PermissionRequest[]; unreadable: number }> {
    const snapshot = await within(ref(id).refresh(), timeout, signal);
    const requests: PermissionRequest[] = [];
    let unreadable = 0;
    try {
      const pending = snapshot?.agent?.pendingPermissions;
      if (!Array.isArray(pending)) return { requests: [], unreadable: 0 };
      for (let index = 0; index < pending.length; index++) {
        try {
          const request = normalizePermission(pending[index]);
          if (request !== null) requests.push(request);
          else unreadable++;
        } catch { unreadable++; }
      }
    } catch {
      return { requests: [], unreadable: 1 };
    }
    return { requests, unreadable };
  }
  const timeout = opts?.callTimeoutMs ?? 8000;
  async function walkTurn(
    agent: ReturnType<typeof ref>,
    after: Cursor,
    key: string,
    signal: AbortSignal | undefined,
    hooks: {
      maxPages?: number;
      onTurnEntry(item: TimelineEntry["item"]): void;
      onOtherTurnEntry?(entry: TimelineEntry): void;
      onTurnId?(id: string): void;
    },
  ): Promise<boolean> {
    let cursor = after;
    let turn: string | undefined;
    let pages = 0;
    for (;;) {
      const page = await within(
        agent.timeline.refetch({ direction: "after", projection: "canonical", limit: 100, cursor }),
        timeout,
        signal,
      );
      pages += 1;
      if (page.epoch !== after.epoch || page.gap || page.reset || page.staleCursor) return false;
      for (const entry of page.entries) {
        if (entry.seqStart <= after.seq) continue;
        const item = entry.item;
        if (item.type === "user_message" && (item.messageId === key || item.clientMessageId === key)) {
          if (turn || !entry.turnId) return false;
          turn = entry.turnId;
          hooks.onTurnId?.(turn);
        }
        if (!turn) continue;
        if (entry.turnId !== turn) {
          hooks.onOtherTurnEntry?.(entry);
          continue;
        }
        hooks.onTurnEntry(item);
      }
      if (!page.hasNewer) return Boolean(turn);
      if (hooks.maxPages !== undefined && pages >= hooks.maxPages) return false;
      if (!page.endCursor || page.endCursor.seq <= cursor.seq) return false;
      cursor = page.endCursor;
    }
  }
  function createFormalReplyScanner(): FormalReplyScanner {
    let text = ""; let newSegment = true;
    const messageText = new Map<string | undefined, string>();
    const messageIds = new Set<string>();
    return {
      onEntry(item) {
        if (item.type !== "assistant_message") { newSegment = true; return; }
        if (newSegment) { text = ""; messageText.clear(); messageIds.clear(); newSegment = false; }
        if (typeof item.messageId === "string" && item.messageId.length > 0) messageIds.add(item.messageId);
        // Cumulative providers repeat the already emitted prefix for a message.
        const previous = messageText.get(item.messageId) ?? "";
        const cumulative = item.text.length > previous.length && item.text.startsWith(previous);
        const delta = cumulative ? item.text.slice(previous.length) : item.text;
        messageText.set(item.messageId, previous + delta);
        text += delta;
      },
      candidate: () => ({ text, messageIds }),
    };
  }
  async function scan(agent: ReturnType<typeof ref>, after: Cursor, key: string, signal?: AbortSignal): Promise<Outcome | null> {
    const reply = createFormalReplyScanner();
    let laterRequest = false;
    const found = await walkTurn(agent, after, key, signal, {
      onOtherTurnEntry(entry) { if (entry.turnId && entry.item.type === "user_message") laterRequest = true; },
      onTurnEntry(item) { reply.onEntry(item); },
    });
    if (!found) return null;
    const { text } = reply.candidate();
    if (!text.trim() && laterRequest) return { kind: "attention", reason: "interrupted" };
    return { kind: "reply", text };
  }

  async function readCompletedReply(id: string, after: Cursor, key: string, signal?: AbortSignal,
    recoverEpoch = false): Promise<Outcome> {
    const agent = ref(id);
    let cursor = after;
    if (recoverEpoch) {
      const tail = await within(agent.timeline.refetch({ direction: "tail", projection: "canonical", limit: 1 }), timeout, signal);
      if (tail.epoch !== after.epoch) cursor = { epoch: tail.epoch, seq: 0 };
    }
    for (let attempt = 0; attempt <= 3; attempt++) {
      if (attempt) await wait(2000, signal, opts?.clock);
      const outcome = await scan(agent, cursor, key, signal);
      if (outcome) return outcome;
    }
    return { kind: "attention", reason: "unmatched" };
  }

  async function observeTurn(id: string, after: Cursor, key: string, alreadySent: boolean,
    onEnd: (outcome: TurnEnd) => void, signal: AbortSignal, onLost: () => void): Promise<TurnObservation | undefined> {
    const agent = ref(id);
    if (typeof agent.timeline.subscribe !== "function") return;
    let turnId: string | undefined;
    let active = true;
    let recovery: Promise<void> | undefined;
    let recoverFromHistory = alreadySent;
    const recentEnds = new Map<string, TurnEnd>();
    function match(id: string) {
      if (!active) return;
      turnId = id;
      const ended = recentEnds.get(id);
      if (ended) onEnd(ended);
    }
    function lost() {
      if (!active) return;
      active = false;
      onLost();
    }
    function backfill() {
      if (!active || turnId || recovery) return;
      recovery = (async () => {
        // A replacement epoch changes sequence numbers, but the request key still identifies the prompt.
        const tail = await within(agent.timeline.refetch({ direction: "tail", projection: "canonical", limit: 1 }), timeout, signal);
        const cursor = tail.epoch === after.epoch ? after : { epoch: tail.epoch, seq: 0 };
        let matched: string | undefined;
        const found = await walkTurn(agent, cursor, key, signal, {
          maxPages: TURN_LOOKUP_MAX_PAGES,
          onTurnId: id => { matched = id; },
          onTurnEntry() {},
        });
        if (found && matched && !turnId) match(matched);
      })().catch(lost).finally(() => { recovery = undefined; });
    }
    const release = agent.timeline.subscribe(({ event }) => {
      if (event.type === "replacement" || event.type === "error") {
        lost();
        return;
      }
      if (event.type === "subscription_restored") {
        recoverFromHistory = true;
        void backfill();
        return;
      }
      if (!active || !("turnId" in event) || !event.turnId) return;
      if (event.type === "timeline" && event.item.type === "user_message" &&
          (event.item.messageId === key || event.item.clientMessageId === key)) {
        match(event.turnId);
        return;
      }
      const ended = event.type === "turn_completed" ? "completed"
        : event.type === "turn_canceled" ? "canceled"
        : event.type === "turn_failed" ? "failed" : null;
      if (!ended) return;
      if (turnId === event.turnId) onEnd(ended);
      else if (!turnId) {
        recentEnds.set(event.turnId, ended);
        if (recentEnds.size > 16) recentEnds.delete(recentEnds.keys().next().value!);
        if (recoverFromHistory) void backfill();
      }
    });
    const stop = () => { active = false; release(); };
    try {
      await within(release.ready, timeout, signal);
    } catch (error) {
      stop();
      throw error;
    }
    if (recoverFromHistory) void backfill();
    return {
      release: stop,
      settleBufferedEnd: () => recentEnds.size > 0 ? recovery : undefined,
    };
  }
  const cancelAgent = conn.cancelAgent;
  async function initiatorByForwardScan(
    agent: ReturnType<typeof ref>,
    epoch: string,
    turnId: string,
    requestKey: string,
    signal?: AbortSignal,
  ): Promise<StopTurnOrigin> {
    let cursor: Cursor = { epoch, seq: 0 };
    let unlinkedUser = false;
    for (let pages = 0; pages < TURN_LOOKUP_MAX_PAGES; pages++) {
      const request = agent.timeline.refetch({ direction: "after", projection: "canonical", limit: 100, cursor });
      const page = await within(request, timeout, signal);
      if (page.epoch !== epoch || page.gap || page.reset || page.staleCursor) return { kind: "unknown" };
      if (page.entries[0]?.seqStart > cursor.seq + 1) return { kind: "unknown" };
      for (const entry of page.entries) {
        if (entry.seqStart <= cursor.seq || entry.item.type !== "user_message") continue;
        if (entry.turnId === turnId) {
          return unlinkedUser ? { kind: "unknown" } : originOf(entry, requestKey, turnId);
        }
        unlinkedUser = !entry.turnId;
      }
      if (!page.hasNewer) return { kind: "unknown" };
      if (!page.endCursor || page.endCursor.epoch !== epoch || page.endCursor.seq <= cursor.seq) return { kind: "unknown" };
      cursor = page.endCursor;
    }
    return { kind: "unknown" };
  }
  async function initiatorOf(
    agent: ReturnType<typeof ref>,
    epoch: string,
    turnId: string,
    requestKey: string,
    target: TimelineEntry,
    signal?: AbortSignal,
  ): Promise<StopTurnOrigin> {
    let cursor = target.seqStart;
    let firstUser = target;
    let previousTurn = false;
    for (let pages = 0; pages < 5; pages++) {
      const before = await within(
        agent.timeline.refetch({
          direction: "before", projection: "canonical", limit: 100, cursor: { epoch, seq: cursor }, wholeTurns: true,
        }),
        timeout,
        signal,
      );
      if (before.epoch !== epoch || before.gap || before.reset || before.staleCursor) return { kind: "unknown" };
      // Older hosts keep item paging and ignore "before"; scan from the start instead of guessing.
      if (before.hasOlder === undefined) return initiatorByForwardScan(agent, epoch, turnId, requestKey, signal);
      const { window, startCursor, endCursor, hasOlder, hasNewer } = before;
      if (!window || window.maxSeq < target.seqEnd || window.minSeq > target.seqStart) return { kind: "unknown" };
      if (before.entries.length === 0) {
        // Sequences start at 1. An empty page at a later retained minimum can hide a prompt.
        return cursor === 1 && window.minSeq === 1 && hasOlder === false && hasNewer === true &&
          startCursor === null && endCursor === null ? originOf(firstUser, requestKey, turnId) : { kind: "unknown" };
      }
      const entries = [...before.entries].sort((a, b) => b.seqStart - a.seqStart);
      const start = startCursor?.seq;
      if (start === undefined || startCursor?.epoch !== epoch || start !== entries.at(-1)?.seqStart ||
          start >= cursor || start < window.minSeq || hasOlder !== (start > window.minSeq) ||
          !endCursor || endCursor.epoch !== epoch || endCursor.seq < cursor - 1 ||
          endCursor.seq > window.maxSeq || hasNewer !== (endCursor.seq < window.maxSeq)) return { kind: "unknown" };

      // Keep paging back even after a different turn appears. If this turn reappears,
      // the purported boundary did not establish which user message started it.
      for (const entry of entries) {
        if (entry.seqStart >= cursor) continue; // wholeTurns can extend past the requested cursor.
        if (entry.turnId === turnId) {
          if (previousTurn) return { kind: "unknown" };
          if (entry.item.type === "user_message") firstUser = entry;
        } else if (entry.turnId) {
          previousTurn = true;
        } else if (!previousTurn && entry.item.type === "user_message") {
          return { kind: "unknown" };
        }
      }
      if (!hasOlder) return previousTurn || start === 1 ? originOf(firstUser, requestKey, turnId) : { kind: "unknown" };
      cursor = start;
    }
    return { kind: "unknown" };
  }
  async function turnOrigin(id: string, after: Cursor, requestKey: string, signal?: AbortSignal): Promise<StopTurnOrigin> {
    const agent = ref(id);
    let cursor = after;
    for (let pages = 0; pages < TURN_LOOKUP_MAX_PAGES; pages++) {
      const request = agent.timeline.refetch({ direction: "after", projection: "canonical", limit: 100, cursor });
      const page = await within(request, timeout, signal);
      if (page.epoch !== after.epoch || page.gap || page.reset || page.staleCursor) return { kind: "unknown" };
      for (const entry of page.entries) {
        if (entry.seqStart <= after.seq) continue;
        const item = entry.item;
        if (item.type === "user_message" && (item.messageId === requestKey || item.clientMessageId === requestKey)) {
          if (!entry.turnId) return { kind: "unknown" };
          return initiatorOf(agent, after.epoch, entry.turnId, requestKey, entry, signal);
        }
      }
      if (!page.hasNewer) return { kind: "unknown" };
      if (!page.endCursor || page.endCursor.epoch !== after.epoch || page.endCursor.seq <= cursor.seq) return { kind: "unknown" };
      cursor = page.endCursor;
    }
    return { kind: "unknown" };
  }
  async function turnOf(id: string, after: Cursor, requestKey: string, signal?: AbortSignal): Promise<string | null> {
    const origin = await turnOrigin(id, after, requestKey, signal);
    return origin.kind === "ours" ? origin.turnId : null;
  }
  return {
    async receiptsSupported() { return conn.receiptsSupported(); },
    async snapshot(id, signal) {
      const agent = (await within(ref(id).refresh(), timeout, signal))?.agent;
      return agent ? { archived: !!agent.archivedAt, busy: !!agent.activeTurn || agent.status === "running" } : null;
    },
    async agentInfo(id, signal) {
      const agent = (await within(ref(id).refresh(), timeout, signal))?.agent;
      return agent ? {
        archived: !!agent.archivedAt,
        cwd: typeof agent.cwd === "string" && agent.cwd.length > 0 ? agent.cwd : null,
      } : null;
    },
    async submitted(id, after, requestKey, signal) {
      const agent = ref(id);
      let cursor = after;
      for (let pages = 0; pages < 20; pages++) {
        let page;
        try {
          page = await within(
            agent.timeline.refetch({ direction: "after", projection: "canonical", limit: 100, cursor }),
            timeout,
            signal,
          );
        } catch {
          return "unknown";
        }
        if (page.epoch !== after.epoch || page.gap || page.reset || page.staleCursor) return "unknown";
        for (const entry of page.entries) {
          if (entry.seqStart <= after.seq) continue;
          const item = entry.item;
          if (item.type === "user_message" && (item.messageId === requestKey || item.clientMessageId === requestKey)) {
            return "found";
          }
        }
        if (!page.hasNewer) return "absent";
        if (!page.endCursor || page.endCursor.seq <= cursor.seq) return "unknown";
        cursor = page.endCursor;
      }
      return "unknown";
    },
    async tail(id, signal) {
      const page = await within(ref(id).timeline.refetch({ direction: "tail", projection: "canonical", limit: 1 }), timeout, signal);
      return { epoch: page.epoch, seq: page.window.maxSeq };
    },
    async send(id, text, requestKey, signal, attachments, behavior) {
      try {
        await within(ref(id).send(text, {
          messageId: requestKey,
          ...(behavior === "queue" ? {} : { activeTurnBehavior: behavior ?? "steer" }),
          ...(attachments && attachments.length > 0
            ? { attachments: attachments.map(file => ({ type: "uploaded_file" as const, ...file })) }
            : {}),
        }), timeout, signal);
        return "accepted";
      } catch (error) {
        return error instanceof Error && error.message === "agent_request_key_conflict" ? "duplicate" : "uncertain";
      }
    },
    observeTurn,
    completedReply: (id, after, key, signal) => readCompletedReply(id, after, key, signal, true),
    async transfer(id, text, requestKey, sourceAgentId, beforeSend, signal, onRefusal) {
      // The guard and the SDK request stay in one synchronous block: no await between
      // the final session/binding/cancel check and the dispatch.
      if (signal?.aborted || !beforeSend()) return "cancelled_before_send";
      try {
        // No activeTurnBehavior: the host queues behind the target's current turn and approval.
        await within(ref(id).send(text, { messageId: requestKey, sourceAgentId }), timeout, signal);
        return "accepted";
      } catch (error) {
        if (!(error instanceof Error) || error.constructor !== Error || isConnectionError(error)) {
          return "uncertain";
        }
        if (error.message === "agent_request_key_conflict") return "duplicate";
        // SDK 0.16.2 drops the response envelope and throws a plain Error.
        // Match only known refusals and the SDK's accepted=false default.
        // Other messages, including agent_request_outcome_unknown, stay uncertain.
        if (["agent_archived", "sendAgentMessage rejected"].includes(error.message)) {
          onRefusal?.(error.message);
          return "rejected";
        }
        return "uncertain";
      }
    },
    async progress(id, after, requestKey, signal) {
      const agent = ref(id);
      const snapshot = (await within(agent.refresh(), timeout, signal))?.agent;
      if (!snapshot) throw new UserFacingError("AGENT_GONE");
      const pending = snapshot.pendingPermissions;
      const waiting = Array.isArray(pending) && pending.length > 0;
      // P022-B4: keep the request ids so the caller can re-check them when this (slow) read returns.
      const pendingIds = waiting ? pending.map(entry => {
        try { return normalizePermission(entry)?.requestId ?? ""; } catch { return ""; }
      }) : [];
      const tracker = createProgressTracker(createFormalReplyScanner());
      const found = await walkTurn(agent, after, requestKey, signal, {
        maxPages: PROGRESS_MAX_PAGES,
        onTurnEntry(item) {
          tracker.onEntry(item);
        },
      });
      const steps = tracker.steps(); const extra = { ...(waiting ? { pendingIds } : {}), ...(found && steps.length > 0 ? { steps } : {}) };
      return found ? { turnFound: true, phase: tracker.phase(), waiting, ...extra }
        : { turnFound: false, phase: "thinking", waiting, ...extra };
    },
    async readTurn(id, cursor, requestKey, signal) {
      const agent = ref(id);
      const start = cursor.seq;
      let position = cursor.seq;
      let turn = cursor.turnId;
      const items: TurnItem[] = [];
      for (let pages = 1; ; pages++) {
        const page = await within(
          agent.timeline.refetch({ direction: "after", projection: "canonical", limit: 100, cursor: { epoch: cursor.epoch, seq: position } }),
          timeout,
          signal,
        );
        if (page.epoch !== cursor.epoch || page.gap || page.reset || page.staleCursor) return { kind: "reset" };
        for (const entry of page.entries) {
          if (entry.seqStart <= start) continue;
          const item = entry.item;
          if (item.type === "user_message" && (item.messageId === requestKey || item.clientMessageId === requestKey)) {
            if (turn === null) {
              if (!entry.turnId) return { kind: "reset" };
              turn = entry.turnId;
            } else if (entry.turnId !== turn) {
              return { kind: "reset" };
            }
            continue;
          }
          if (turn === null) continue;
          if (entry.turnId !== turn) continue;
          if (item.type === "assistant_message") {
            items.push({ kind: "assistant", messageId: item.messageId ?? null, text: item.text });
          } else if (item.type !== "user_message" && item.type !== "reasoning") {
            items.push({ kind: "break" });
          }
        }
        const before = position;
        if (page.endCursor) position = page.endCursor.seq;
        const result: TurnRead = { kind: "items", cursor: { epoch: cursor.epoch, seq: position, turnId: turn }, items, more: false };
        if (!page.hasNewer) return result;
        if (!page.endCursor || page.endCursor.seq <= before) return result;
        if (pages >= READ_TURN_MAX_PAGES) return { ...result, more: true };
      }
    },
    async permissions(id, signal) {
      return (await readPermissions(id, signal)).requests;
    },
    permissionsRead: readPermissions,
    async respondPermission(id, requestId, reply, signal) {
      try {
        const respondAndWait = conn.respondAndWait;
        if (respondAndWait) {
          await within(
            respondAndWait.call(conn, id, requestId, reply, PERMISSION_RESPONSE_TIMEOUT_MS),
            PERMISSION_RESPONSE_TIMEOUT_MS + timeout,
            signal,
          );
          return { kind: "resolved" };
        }
        await within(ref(id).respondToPermission({ requestId, response: reply }), timeout, signal);
        return { kind: "uncertain" };
      } catch (error) {
        try {
          const message = record(error)?.message;
          if (typeof message === "string") {
            if (message.includes("No pending permission request")) return { kind: "gone" };
            if (message.includes("question_answer_required")) return { kind: "invalid" };
            if (message.includes("already being submitted")) return { kind: "busy" };
          }
        } catch { /* An unreadable error message leaves the outcome uncertain. */ }
        return { kind: "uncertain" };
      }
    },
    async finalReply(id, after, key, timeoutMs, signal) {
      const agent = ref(id);
      const { status } = await within(agent.waitForFinish(timeoutMs), timeoutMs + timeout, signal);
      if (status === "timeout") return { kind: "pending" };
      if (status !== "idle") return { kind: "attention", reason: status };
      return readCompletedReply(id, after, key, signal);
    },
    async stopSnapshot(id, signal) {
      const agent = (await within(ref(id).refresh(), timeout, signal))?.agent;
      return agent ? {
        archived: !!agent.archivedAt,
        busy: !!agent.activeTurn || agent.status === "running",
        activeTurnId: agent.activeTurn?.turnId ?? null,
      } : null;
    },
    async questionFallback(id, after, key, confirm, signal) {
      const agent = ref(id);
      const refresh = async () => (await within(agent.refresh(), timeout, signal))?.agent;
      let snapshot = await refresh();
      if (!snapshot) return null;
      if (snapshot.provider !== "antigravity") return "unsupported";
      if (snapshot.archivedAt || !snapshot.activeTurn) return null;
      const tracker = createQuestionTracker(createFormalReplyScanner());
      let turnId: string | undefined;
      const found = await walkTurn(agent, after, key, signal, {
        maxPages: PROGRESS_MAX_PAGES,
        onTurnId: id => { turnId = id; },
        onTurnEntry: tracker.onEntry,
      });
      const question = found ? tracker.question() : null;
      if (!question) return null;
      if (confirm) snapshot = await refresh();
      if (snapshot?.pendingPermissions?.length) return "permission";
      return snapshot?.activeTurn?.turnId === turnId && !snapshot?.archivedAt ? question : null;
    },
    turnOf,
    turnOrigin,
    ...(cancelAgent ? {
      async cancelAgent(id: string) {
        await cancelAgent(id);
      },
    } : {}),
  };
}

function originOf(entry: TimelineEntry, requestKey: string, turnId: string): StopTurnOrigin {
  const item = entry.item;
  if (item.type !== "user_message" || (!item.messageId && !item.clientMessageId)) return { kind: "unknown" };
  return item.messageId === requestKey || item.clientMessageId === requestKey
    ? { kind: "ours", turnId }
    : { kind: "other" };
}

const READ_TOOLS = new Set(["read", "read_file", "readfile", "view", "view_file", "viewfile", "cat", "open_file", "file_read"]);
const SEARCH_TOOLS = new Set(["search", "grep", "grep_search", "glob", "find", "find_by_name", "find_files", "ripgrep", "rg", "list_dir", "list_directory", "ls", "code_search"]);
const SHELL_TOOLS = new Set(["shell", "bash", "exec", "exec_command", "run_command", "run_shell", "terminal", "powershell", "cmd", "sh"]);
const EDIT_TOOLS = new Set(["edit", "edit_file", "write", "write_file", "write_to_file", "apply_patch", "patch", "replace_file_content", "multi_replace_file_content", "str_replace", "notebookedit", "notebook_edit", "create_file"]);
const BROWSE_TOOLS = new Set(["fetch", "web_fetch", "webfetch", "web_search", "websearch", "search_web", "read_url_content", "browse", "open_url", "curl"]);

function trimNonEmpty(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function classifyToolName(name: string): ToolStepAction {
  const lower = name.trim().toLowerCase();
  if (READ_TOOLS.has(lower)) return "read";
  if (BROWSE_TOOLS.has(lower)) return "browse";
  if (SEARCH_TOOLS.has(lower)) return "search";
  if (SHELL_TOOLS.has(lower)) return "shell";
  if (EDIT_TOOLS.has(lower)) return "edit";
  return "other";
}

function extractFallbackTarget(detail: Record<string, unknown> | undefined, action: ToolStepAction): string | null {
  if (!detail) return null;
  if (detail.type === "plain_text") return trimNonEmpty(detail.label) ?? trimNonEmpty(detail.text);
  const input = detail.type === "unknown" ? record(detail.input) : detail;
  if (!input) return null;
  const keys = action === "read" || action === "edit"
    ? ["filePath", "file_path", "path", "target_file", "targetFile", "AbsolutePath", "TargetFile"]
    : action === "shell"
    ? ["command", "cmd", "CommandLine"]
    : action === "browse"
    ? ["url", "Url", "query", "Query"]
    : ["query", "Query", "pattern", "Pattern", "path", "SearchPath"];
  for (const key of keys) {
    const found = trimNonEmpty(input[key]);
    if (found) return found;
  }
  return null;
}

function extractToolStep(item: Extract<TimelineEntry["item"], { type: "tool_call" }>): Extract<ProgressStep, { kind: "tool" }> {
  const name = typeof item.name === "string" ? item.name.trim() : "";
  const detail = record(item.detail);
  const detailType = typeof detail?.type === "string" ? detail.type : "";
  if (detailType === "read") return { kind: "tool", action: "read", name, target: trimNonEmpty(detail?.filePath) };
  if (detailType === "shell") return { kind: "tool", action: "shell", name, target: trimNonEmpty(detail?.command) };
  if (detailType === "edit" || detailType === "write") return { kind: "tool", action: "edit", name, target: trimNonEmpty(detail?.filePath) };
  if (detailType === "fetch") return { kind: "tool", action: "browse", name, target: trimNonEmpty(detail?.url) };
  if (detailType === "search") {
    const browse = detail?.toolName === "web_search" || classifyToolName(name) === "browse";
    return { kind: "tool", action: browse ? "browse" : "search", name, target: trimNonEmpty(detail?.query) };
  }
  const action = classifyToolName(name);
  return { kind: "tool", action, name, target: action === "other" ? null : extractFallbackTarget(detail, action) };
}

function firstNonEmptyLine(text: string): string | null {
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.length > 0) return trimmed;
  }
  return null;
}

type FormalReplyScanner = {
  onEntry(item: TimelineEntry["item"]): void;
  candidate(): { text: string; messageIds: ReadonlySet<string> };
};

function createQuestionTracker(reply: FormalReplyScanner) {
  const calls = new Map<string, { status: string; input: unknown }>();
  return {
    onEntry(item: TimelineEntry["item"]) {
      reply.onEntry(item);
      if (item.type !== "tool_call" || item.name !== "ask_question" || !item.callId) return;
      const input = item.input ?? record(item.detail)?.input ?? calls.get(item.callId)?.input;
      calls.set(item.callId, { status: item.status, input });
    },
    question(): RunningQuestion | null {
      for (const [callId, call] of calls) {
        if (call.status === "running") return { callId, input: call.input, text: reply.candidate().text };
      }
      return null;
    },
  };
}

type TrackedEntry =
  | { kind: "tool"; step: ProgressStep }
  | { kind: "text"; text: string; messageIds: Set<string>; followedByTool: boolean };

function createProgressTracker(replyScanner: FormalReplyScanner) {
  let phase: AgentProgress["phase"] = "thinking";
  const entries: TrackedEntry[] = [];
  const toolIndex = new Map<string, number>();
  const messageText = new Map<string | undefined, string>();
  let activeText: Extract<TrackedEntry, { kind: "text" }> | null = null;

  return {
    phase: () => phase,
    steps(): ProgressStep[] {
      // Derive the formal reply candidate from the exact same scanner logic used by scan():
      // exclude any text belonging to the same assistant messageId or contained (trimmed) in the candidate.
      const candidate = replyScanner.candidate();
      const candidateText = candidate.text.replaceAll("\r\n", "\n");
      let lastTextIdx = -1;
      for (let i = entries.length - 1; i >= 0; i--) {
        const entry = entries[i];
        if (entry.kind === "text" && firstNonEmptyLine(entry.text) !== null) {
          lastTextIdx = i;
          break;
        }
      }
      const out: ProgressStep[] = [];
      for (let i = 0; i < entries.length; i++) {
        const entry = entries[i];
        if (entry.kind === "tool") {
          out.push(entry.step);
        } else if (entry.followedByTool && i < lastTextIdx) {
          const sameMessage = [...entry.messageIds].some(id => candidate.messageIds.has(id));
          const trimmed = entry.text.replaceAll("\r\n", "\n").trim();
          const partOfCandidate = trimmed.length > 0 && candidateText.includes(trimmed);
          if (!sameMessage && !partOfCandidate) {
            const narration = firstNonEmptyLine(entry.text);
            if (narration !== null) out.push({ kind: "text", text: narration });
          }
        }
      }
      return out;
    },
    onEntry(item: TimelineEntry["item"]) {
      replyScanner.onEntry(item);
      if (item.type === "assistant_message") {
        phase = "writing";
        if (activeText === null) {
          activeText = { kind: "text", text: "", messageIds: new Set<string>(), followedByTool: false };
          entries.push(activeText);
          messageText.clear();
        }
        if (typeof item.messageId === "string" && item.messageId.length > 0) activeText.messageIds.add(item.messageId);
        const previous = messageText.get(item.messageId) ?? "";
        const cumulative = item.text.length > previous.length && item.text.startsWith(previous);
        const delta = cumulative ? item.text.slice(previous.length) : item.text;
        messageText.set(item.messageId, previous + delta);
        activeText.text += delta;
        return;
      }
      // Match scan(): any non-assistant_message item ends the current assistant text segment.
      activeText = null;
      messageText.clear();
      if (item.type !== "tool_call") return;
      phase = "tool";
      for (let i = entries.length - 1; i >= 0; i--) {
        const prev = entries[i];
        if (prev.kind === "text") {
          if (prev.followedByTool) break;
          prev.followedByTool = true;
        }
      }
      const step = extractToolStep(item);
      const callId = typeof item.callId === "string" && item.callId.length > 0 ? item.callId : null;
      if (callId !== null && toolIndex.has(callId)) {
        const idx = toolIndex.get(callId)!;
        const prev = entries[idx];
        if (prev.kind === "tool" && prev.step.kind === "tool") {
          prev.step = { ...step, target: step.target ?? prev.step.target };
        }
        return;
      }
      entries.push({ kind: "tool", step });
      if (callId !== null) toolIndex.set(callId, entries.length - 1);
    },
  };
}
