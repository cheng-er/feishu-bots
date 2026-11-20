import type { PaseoApi } from "@getpaseo/client";
import { within } from "./deadline.ts";

type Cursor = { epoch: string; seq: number };
type Outcome = { kind: "reply"; text: string } | { kind: "pending" }
  | { kind: "attention"; reason: "permission" | "error" | "unmatched" };

export interface AgentPort {
  receiptsSupported(): Promise<boolean>;
  snapshot(agentId: string): Promise<{ archived: boolean; busy: boolean } | null>;
  tail(agentId: string): Promise<Cursor>;
  send(agentId: string, text: string, requestKey: string): Promise<"accepted" | "duplicate" | "uncertain">;
  finalReply(agentId: string, after: Cursor, requestKey: string, timeoutMs: number): Promise<Outcome>;
}

export function createAgentPort(conn: { api: PaseoApi; receiptsSupported(): boolean }, opts?: { callTimeoutMs?: number }): AgentPort {
  const ref = (id: string) => conn.api.agents.ref(id);
  const timeout = opts?.callTimeoutMs ?? 8000;
  return {
    async receiptsSupported() { return conn.receiptsSupported(); },
    async snapshot(id) {
      const agent = (await within(ref(id).refresh(), timeout))?.agent;
      return agent ? { archived: !!agent.archivedAt, busy: !!agent.activeTurn || agent.status === "running" } : null;
    },
    async tail(id) {
      const page = await within(ref(id).timeline.refetch({ direction: "tail", projection: "canonical", limit: 1 }), timeout);
      return { epoch: page.epoch, seq: page.window.maxSeq };
    },
    async send(id, text, requestKey) {
      try {
        await within(ref(id).send(text, { messageId: requestKey, activeTurnBehavior: "steer" }), timeout);
        return "accepted";
      } catch (error) {
        return error instanceof Error && error.message === "agent_request_key_conflict" ? "duplicate" : "uncertain";
      }
    },
    async finalReply(id, after, key, timeoutMs) {
      const agent = ref(id);
      const { status } = await within(agent.waitForFinish(timeoutMs), timeoutMs + timeout);
      if (status === "timeout") return { kind: "pending" };
      if (status !== "idle") return { kind: "attention", reason: status };
      let cursor = after;
      let turn: string | undefined;
      let text = "";
      const unmatched = { kind: "attention", reason: "unmatched" } as const;
      for (;;) {
        const page = await within(agent.timeline.refetch({ direction: "after", projection: "canonical", limit: 100, cursor }), timeout);
        if (page.epoch !== after.epoch || page.gap || page.reset || page.staleCursor) return unmatched;
        for (const entry of page.entries) {
          if (entry.seqStart <= after.seq) continue;
          const item = entry.item;
          if (item.type === "user_message" && (item.messageId === key || item.clientMessageId === key)) {
            if (turn || !entry.turnId) return unmatched;
            turn = entry.turnId;
          }
          if (turn && entry.turnId === turn && item.type === "assistant_message") text = item.text;
        }
        if (!page.hasNewer) return turn ? { kind: "reply", text } : unmatched;
        if (!page.endCursor || page.endCursor.seq <= cursor.seq) return unmatched;
        cursor = page.endCursor;
      }
    },
  };
}
