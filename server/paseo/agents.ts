import type { PaseoApi } from "@getpaseo/client";
import { UserFacingError } from "../core/errors.ts";
import type { AgentProgress, TurnCursor, TurnItem, TurnRead } from "../core/types.ts";
import { within, wait, type TimerClock } from "./deadline.ts";

type Cursor = { epoch: string; seq: number };
type TimelineEntry = Awaited<ReturnType<ReturnType<PaseoApi["agents"]["ref"]>["timeline"]["refetch"]>>["entries"][number];
type Outcome = { kind: "reply"; text: string } | { kind: "pending" }
  | { kind: "attention"; reason: "permission" | "error" | "unmatched" | "interrupted" };

const PROGRESS_MAX_PAGES = 20;
const READ_TURN_MAX_PAGES = 5;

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
  finalReply(agentId: string, after: Cursor, requestKey: string, timeoutMs: number, signal?: AbortSignal): Promise<Outcome>;
}

export function createAgentPort(conn: { api: PaseoApi; receiptsSupported(): boolean }, opts?: { callTimeoutMs?: number; clock?: TimerClock }): AgentPort {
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
  };
}
