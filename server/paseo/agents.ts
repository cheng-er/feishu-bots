import type { PaseoApi } from "@getpaseo/client";
import { UserFacingError } from "../core/errors.ts";
import type { AgentProgress, PermissionReply, PermissionRequest, RespondResult, TurnCursor, TurnItem, TurnRead } from "../core/types.ts";
import { within, wait, type TimerClock } from "./deadline.ts";

type Cursor = { epoch: string; seq: number };
type TimelineEntry = Awaited<ReturnType<ReturnType<PaseoApi["agents"]["ref"]>["timeline"]["refetch"]>>["entries"][number];
type Outcome = { kind: "reply"; text: string } | { kind: "pending" }
  | { kind: "attention"; reason: "permission" | "error" | "unmatched" | "interrupted" };
export type StopTurnOrigin = { kind: "ours"; turnId: string } | { kind: "other" } | { kind: "unknown" };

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
  const input = Array.isArray(rawInput) ? undefined : record(rawInput);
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
      questions.push({
        header: nonEmptyString(item.header), question: item.question, options, multiSelect: item.multiSelect === true,
      });
    }
  }
  return {
    requestId,
    kind: kind === "tool" || kind === "plan" || kind === "question" ? kind : "other",
    name: typeof name === "string" ? name : "",
    title: nonEmptyString(title),
    description: nonEmptyString(description),
    detail: permissionDetail(detail, input),
    planText: nonEmptyString(record(metadata)?.planText),
    actions: normalizedActions,
    questions,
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
  tail(agentId: string, signal?: AbortSignal): Promise<Cursor>;
  send(agentId: string, text: string, requestKey: string, signal?: AbortSignal): Promise<"accepted" | "duplicate" | "uncertain">;
  progress(agentId: string, after: Cursor, requestKey: string, signal?: AbortSignal): Promise<AgentProgress>;
  readTurn(agentId: string, cursor: TurnCursor, requestKey: string, signal?: AbortSignal): Promise<TurnRead>;
  permissions(agentId: string, signal?: AbortSignal): Promise<PermissionRequest[]>;
  respondPermission(agentId: string, requestId: string, reply: PermissionReply, signal?: AbortSignal): Promise<RespondResult>;
  finalReply(agentId: string, after: Cursor, requestKey: string, timeoutMs: number, signal?: AbortSignal): Promise<Outcome>;
  // G2: stop needs a fresh active-turn id and the turn id of a recorded request.
  stopSnapshot?(agentId: string, signal?: AbortSignal): Promise<{ archived: boolean; busy: boolean; activeTurnId: string | null } | null>;
  turnOf?(agentId: string, after: Cursor, requestKey: string, signal?: AbortSignal): Promise<string | null>;
  turnOrigin?(agentId: string, after: Cursor, requestKey: string, signal?: AbortSignal): Promise<StopTurnOrigin>;
  cancelAgent?(agentId: string, signal?: AbortSignal): Promise<void>;
}

export function createAgentPort(conn: {
  api: PaseoApi;
  receiptsSupported(): boolean;
  cancelAgent?(agentId: string): Promise<void>;
  respondAndWait?(agentId: string, requestId: string, response: PermissionReply, timeoutMs: number): Promise<unknown>;
}, opts?: { callTimeoutMs?: number; clock?: TimerClock }): AgentPort {
  const ref = (id: string) => conn.api.agents.ref(id);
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
  async function scan(agent: ReturnType<typeof ref>, after: Cursor, key: string, signal?: AbortSignal): Promise<Outcome | null> {
    let text = "";
    let newSegment = true;
    const messageText = new Map<string | undefined, string>();
    let laterRequest = false;
    const found = await walkTurn(agent, after, key, signal, {
      onOtherTurnEntry(entry) {
        if (entry.turnId && entry.item.type === "user_message") laterRequest = true;
      },
      onTurnEntry(item) {
        if (item.type !== "assistant_message") {
          newSegment = true;
          return;
        }
        if (newSegment) {
          text = "";
          messageText.clear();
          newSegment = false;
        }
        // Cumulative providers repeat the already emitted prefix for a message.
        const previous = messageText.get(item.messageId) ?? "";
        const cumulative = item.text.length > previous.length && item.text.startsWith(previous);
        const delta = cumulative ? item.text.slice(previous.length) : item.text;
        messageText.set(item.messageId, previous + delta);
        text += delta;
      },
    });
    if (!found) return null;
    if (!text.trim() && laterRequest) return { kind: "attention", reason: "interrupted" };
    return { kind: "reply", text };
  }
  const cancelAgent = conn.cancelAgent;
  function originOf(entry: TimelineEntry, requestKey: string, turnId: string): StopTurnOrigin {
    const item = entry.item;
    if (item.type !== "user_message") return { kind: "unknown" };
    return item.messageId === requestKey || item.clientMessageId === requestKey
      ? { kind: "ours", turnId }
      : { kind: "other" };
  }
  async function initiatorByForwardScan(
    agent: ReturnType<typeof ref>,
    epoch: string,
    turnId: string,
    requestKey: string,
    signal?: AbortSignal,
  ): Promise<StopTurnOrigin> {
    let cursor: Cursor = { epoch, seq: 0 };
    for (let pages = 0; pages < TURN_LOOKUP_MAX_PAGES; pages++) {
      const page = await within(
        agent.timeline.refetch({ direction: "after", projection: "canonical", limit: 100, cursor }),
        timeout,
        signal,
      );
      if (page.epoch !== epoch || page.gap || page.reset || page.staleCursor) return { kind: "unknown" };
      for (const entry of page.entries) {
        if (entry.turnId !== turnId) continue;
        return originOf(entry, requestKey, turnId);
      }
      if (!page.hasNewer) return { kind: "unknown" };
      if (!page.endCursor || page.endCursor.seq <= cursor.seq) return { kind: "unknown" };
      cursor = page.endCursor;
    }
    return { kind: "unknown" };
  }
  async function initiatorOf(
    agent: ReturnType<typeof ref>,
    epoch: string,
    turnId: string,
    requestKey: string,
    seqStart: number,
    signal?: AbortSignal,
  ): Promise<StopTurnOrigin> {
    // Page backwards until the first entry of this turn is visible in a complete page.
    let cursor = seqStart;
    let candidate: TimelineEntry | null = null;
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
      const entries = [...before.entries].sort((a, b) => a.seqStart - b.seqStart);
      const same = entries.filter(entry => entry.turnId === turnId && entry.seqStart < cursor);
      if (same.length > 0) {
        const earliest = same[0];
        candidate = earliest;
        if (entries.some(entry => entry.seqStart < earliest.seqStart && entry.turnId !== turnId)) {
          return originOf(earliest, requestKey, turnId);
        }
      } else if (candidate !== null) {
        return originOf(candidate, requestKey, turnId);
      }
      if (!before.hasOlder) {
        if (entries.length === 0) {
          // An empty page with newer entries is a retained-window boundary, not history start.
          return before.hasNewer ? { kind: "unknown" } : { kind: "ours", turnId };
        }
        return candidate ? originOf(candidate, requestKey, turnId) : { kind: "ours", turnId };
      }
      const end = before.endCursor?.seq;
      if (end === undefined || end >= cursor) return { kind: "unknown" };
      cursor = end;
    }
    return { kind: "unknown" };
  }
  async function turnOrigin(id: string, after: Cursor, requestKey: string, signal?: AbortSignal): Promise<StopTurnOrigin> {
    const agent = ref(id);
    let cursor = after;
    for (let pages = 0; pages < TURN_LOOKUP_MAX_PAGES; pages++) {
      const page = await within(
        agent.timeline.refetch({ direction: "after", projection: "canonical", limit: 100, cursor }),
        timeout,
        signal,
      );
      if (page.epoch !== after.epoch || page.gap || page.reset || page.staleCursor) return { kind: "unknown" };
      for (const entry of page.entries) {
        if (entry.seqStart <= after.seq) continue;
        const item = entry.item;
        if (item.type === "user_message" && (item.messageId === requestKey || item.clientMessageId === requestKey)) {
          if (!entry.turnId) return { kind: "unknown" };
          return initiatorOf(agent, after.epoch, entry.turnId, requestKey, entry.seqStart, signal);
        }
      }
      if (!page.hasNewer) return { kind: "unknown" };
      if (!page.endCursor || page.endCursor.seq <= cursor.seq) return { kind: "unknown" };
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
    async tail(id, signal) {
      const page = await within(ref(id).timeline.refetch({ direction: "tail", projection: "canonical", limit: 1 }), timeout, signal);
      return { epoch: page.epoch, seq: page.window.maxSeq };
    },
    async send(id, text, requestKey, signal) {
      try {
        await within(ref(id).send(text, { messageId: requestKey, activeTurnBehavior: "steer" }), timeout, signal);
        return "accepted";
      } catch (error) {
        return error instanceof Error && error.message === "agent_request_key_conflict" ? "duplicate" : "uncertain";
      }
    },
    async progress(id, after, requestKey, signal) {
      const agent = ref(id);
      const snapshot = (await within(agent.refresh(), timeout, signal))?.agent;
      if (!snapshot) throw new UserFacingError("AGENT_GONE");
      const waiting = Array.isArray(snapshot.pendingPermissions) && snapshot.pendingPermissions.length > 0;
      let phase: AgentProgress["phase"] = "thinking";
      const found = await walkTurn(agent, after, requestKey, signal, {
        maxPages: PROGRESS_MAX_PAGES,
        onTurnEntry(item) {
          if (item.type === "tool_call") phase = "tool";
          else if (item.type === "assistant_message") phase = "writing";
        },
      });
      return found ? { turnFound: true, phase, waiting } : { turnFound: false, phase: "thinking", waiting };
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
      const snapshot = await within(ref(id).refresh(), timeout, signal);
      const requests: PermissionRequest[] = [];
      try {
        const pending = snapshot?.agent?.pendingPermissions;
        if (!Array.isArray(pending)) return [];
        for (let index = 0; index < pending.length; index++) {
          try {
            const request = normalizePermission(pending[index]);
            if (request !== null) requests.push(request);
          } catch { /* Skip this unreadable request. */ }
        }
      } catch {
        return [];
      }
      return requests;
    },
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
      for (let attempt = 0; attempt <= 3; attempt++) {
        if (attempt) await wait(2000, signal, opts?.clock);
        const outcome = await scan(agent, after, key, signal);
        if (outcome) return outcome;
      }
      return { kind: "attention", reason: "unmatched" };
    },
    async stopSnapshot(id, signal) {
      const agent = (await within(ref(id).refresh(), timeout, signal))?.agent;
      return agent ? {
        archived: !!agent.archivedAt,
        busy: !!agent.activeTurn || agent.status === "running",
        activeTurnId: agent.activeTurn?.turnId ?? null,
      } : null;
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
