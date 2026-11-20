import { createAgentPort, type AgentPort } from "../../server/paseo/agents.ts";

type Item = { type: "user_message" | "assistant_message"; text: string; messageId?: string; clientMessageId?: string };
type Entry = { item: Item; turnId: string; seqStart: number; seqEnd: number };
// Protocol 0.16.2 messages.d.ts:13977–14005, agent-types.d.ts:320–329.
export class FakePaseo implements AgentPort {
  receipts = true;
  missing = false;
  archived = false;
  finish: "timeout" | "permission" | "error" | "idle" = "idle";
  response = "reply";
  omitId = false;
  pageSize = 100;
  sendGate?: Promise<void>;
  errors: Error[] = [];
  calls: { id: string; text: string; messageId: string; activeTurnBehavior: string }[] = [];
  received = new Map<string, string>();
  history = new Map<string, Entry[]>();
  waits = 0;
  closes = 0;

  append(id: string, turnId: string, item: Item) {
    const entries = this.history.get(id) ?? [];
    const seq = entries.length + 1;
    entries.push({ seqStart: seq, seqEnd: seq, turnId, item });
    this.history.set(id, entries);
  }
  readonly api = { agents: { ref: (id: string) => ({
    refresh: async () => this.missing ? null : { agent: { archivedAt: this.archived ? "date" : null,
      status: this.finish === "timeout" ? "running" : "idle" } },
    send: async (text: string, options: {messageId: string; activeTurnBehavior: string}) => {
      const key = options.messageId;
      this.calls.push({ id, text, ...options });
      await this.sendGate;
      if (this.errors.length) throw this.errors.shift();
      const prior = this.received.get(key);
      if (prior !== undefined) {
        if (prior !== text) throw Error("agent_request_key_conflict");
        return;
      }
      this.received.set(key, text);
      this.append(id, key, { type: "user_message", text, ...(this.omitId ? {} : { clientMessageId: key }) });
      this.append(id, key, { type: "assistant_message", text: this.response });
    },
    waitForFinish: async () => { this.waits++; return { status: this.finish }; },
    timeline: { refetch: async ({ direction, cursor, limit, projection }: {
      direction: string; cursor?: { seq: number }; limit: number; projection: string;
    }) => {
      if (projection !== "canonical") throw Error("Expected canonical projection");
      const history = this.history.get(id) ?? [];
      const entries = direction === "tail" ? history.slice(-limit)
        : history.slice(cursor!.seq, cursor!.seq + Math.min(this.pageSize, limit));
      const seq = entries.at(-1)?.seqEnd ?? 0;
      return { entries, epoch: "e", window: { maxSeq: history.length }, hasNewer: seq < history.length,
        endCursor: { epoch: "e", seq }, reset: false, staleCursor: false, gap: false };
    } },
  }) } } as unknown as Parameters<typeof createAgentPort>[0]["api"];
  private port = createAgentPort({ api: this.api, receiptsSupported: () => this.receipts });
  receiptsSupported = this.port.receiptsSupported;
  snapshot = this.port.snapshot;
  tail = this.port.tail;
  send = this.port.send;
  finalReply = this.port.finalReply;
  async close() { this.closes++; }
}
