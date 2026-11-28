import { createAgentPort, type AgentPort } from "../../server/paseo/agents.ts";

import { wait, type TimerClock } from "../../server/paseo/deadline.ts";

type Item = { type: "user_message" | "assistant_message"; text: string; messageId?: string; clientMessageId?: string }
  | { type: "reasoning"; text: string }
  | { type: "tool_call"; callId: string; name: string; detail: { type: "search"; query: string }; error: null; status: "completed" };
type Entry = { item: Item; turnId?: string; seqStart: number; seqEnd: number };
// Protocol 0.16.2 messages.d.ts:13977–14005, agent-types.d.ts:320–329.
export class FakePaseo implements AgentPort {
  receipts = true;
  missing = false;
  archived = false;
  agentTitles = new Map<string, string | null>();
  archivedAgents = new Set<string>();
  missingAgents = new Set<string>();
  finish: "timeout" | "permission" | "error" | "idle" = "idle";
  response = "reply";
  responseItems?: Item[];
  online = true;
  connected = () => this.online;
  waitGate?: Promise<void>;
  refreshGate?: Promise<void>;
  waitErrors: Error[] = [];
  closeError?: Error;
  private waiters = new Set<(reason: Error) => void>();
  private async awaitGate(gate: Promise<void>, timeoutMs?: number): Promise<"ready" | "timeout"> {
    const closed = Promise.withResolvers<never>();
    const timer = new AbortController();
    this.waiters.add(closed.reject);
    try {
      const alternatives: Promise<"ready" | "timeout">[] = [closed.promise, gate.then(() => "ready")];
      if (timeoutMs !== undefined) {
        alternatives.push(wait(timeoutMs, timer.signal, this.clock).then(() => "timeout"));
      }
      return await Promise.race(alternatives);
    } finally {
      this.waiters.delete(closed.reject);
      timer.abort();
    }
  }
  omitId = false;
  pageSize = 100;
  epoch = "e";
  pendingPermissions?: unknown;
  pendingPermissionsByAgent = new Map<string, unknown>();
  readonly responds: { agentId: string; requestId: string; response: unknown; via: "wait" | "api" }[] = [];
  respondResults: (unknown | Error)[] = [];
  waitSupported = true;
  timelineFlags: { gap?: boolean; reset?: boolean; staleCursor?: boolean; freezeCursor?: boolean } = {};
  sendGate?: Promise<void>;
  errors: Error[] = [];
  calls: { id: string; text: string; messageId: string; activeTurnBehavior: string }[] = [];
  received = new Map<string, string>();
  history = new Map<string, Entry[]>();
  readonly refetches: { id: string; direction: string; projection: string; limit: number; cursor?: { epoch?: string; seq: number } }[] = [];
  waits = 0;
  closes = 0;

  append(id: string, turnId: string | undefined, item: Item) {
    this.appendSpan(id, turnId, item, 1);
  }
  appendSpan(id: string, turnId: string | undefined, item: Item, width: number) {
    const entries = this.history.get(id) ?? [];
    const seqStart = (entries.at(-1)?.seqEnd ?? 0) + 1;
    entries.push({ seqStart, seqEnd: seqStart + width - 1, turnId, item });
    this.history.set(id, entries);
  }
  agentRows: { id: string; title: string | null; cwd: string; updatedAt: string; archivedAt: string | null }[] = [];
  agentPages: (string | undefined)[] = [];
  agentListGate?: Promise<void>;
  listAgents = async ({ page }: { page: { cursor?: string } }) => {
    this.agentPages.push(page.cursor);
    if (this.agentListGate) await this.agentListGate;
    if (!this.online) throw Error("offline");
    const start = Number(page.cursor ?? 0);
    const end = start + 2;
    const hasMore = end < this.agentRows.length;
    return { entries: this.agentRows.slice(start, end).map(agent => ({ agent })), pageInfo: { hasMore, nextCursor: hasMore ? String(end) : null } };
  };
  private async respond(agentId: string, requestId: string, response: unknown, via: "wait" | "api") {
    this.responds.push({ agentId, requestId, response, via });
    const result = this.respondResults.shift();
    if (result instanceof Error) throw result;

    if (this.pendingPermissionsByAgent.has(agentId)) {
      const pending = this.pendingPermissionsByAgent.get(agentId);
      if (Array.isArray(pending)) this.pendingPermissionsByAgent.set(agentId, pending.filter(request => request?.id !== requestId));
    } else if (Array.isArray(this.pendingPermissions)) {
      this.pendingPermissions = this.pendingPermissions.filter(request => request?.id !== requestId);
    }
    return result;
  }
  readonly api = { agents: { list: this.listAgents, ref: (id: string) => ({
    refresh: async () => {
      if (this.refreshGate) await this.awaitGate(this.refreshGate);
      if (!this.online) throw Error("DAEMON_CONNECTION_LOST");
      if (this.missing || this.missingAgents.has(id)) return null;
      const perms = this.pendingPermissionsByAgent.has(id) ? this.pendingPermissionsByAgent.get(id) : this.pendingPermissions;
      return { agent: {
        archivedAt: (this.archived || this.archivedAgents.has(id)) ? "date" : null,
        ...(this.agentTitles.has(id) ? { title: this.agentTitles.get(id) } : {}),
        status: this.finish === "timeout" ? "running" : "idle",
        ...(perms !== undefined ? { pendingPermissions: perms } : {}),
      } };
    },
    send: async (text: string, options: {messageId: string; activeTurnBehavior: string}) => {
      const key = options.messageId;
      this.calls.push({ id, text, ...options });
      if (this.sendGate) await this.awaitGate(this.sendGate);
      if (this.errors.length) throw this.errors.shift();
      const prior = this.received.get(key);
      if (prior !== undefined) {
        if (prior !== text) throw Error("agent_request_key_conflict");
        return;
      }
      this.received.set(key, text);
      this.append(id, key, { type: "user_message", text, ...(this.omitId ? {} : { clientMessageId: key }) });
      for (const item of this.responseItems ?? [{ type: "assistant_message", text: this.response }]) {
        this.append(id, key, item);
      }
    },
    respondToPermission: async ({ requestId, response }: { requestId: string; response: unknown }) => {
      await this.respond(id, requestId, response, "api");
    },
    waitForFinish: async (ms: number) => {
      this.waits++;
      if (this.waitErrors.length) throw this.waitErrors.shift();
      if (!this.waitGate) return { status: this.finish };
      const result = await this.awaitGate(this.waitGate, ms);
      return { status: result === "timeout" ? "timeout" : this.finish };
    },
    timeline: { refetch: async ({ direction, cursor, limit, projection }: {
      direction: string; cursor?: { epoch?: string; seq: number }; limit: number; projection: string;
    }) => {
      this.refetches.push({ id, direction, projection, limit, ...(cursor ? { cursor: { epoch: cursor.epoch, seq: cursor.seq } } : {}) });
      if (projection !== "canonical") throw Error("Expected canonical projection");
      const history = this.history.get(id) ?? [];
      const maxSeq = history.at(-1)?.seqEnd ?? 0;
      const entries = direction === "tail" ? history.slice(-limit)
        : history.filter(entry => entry.seqStart > (cursor?.seq ?? 0)).slice(0, Math.min(this.pageSize, limit));
      const frozen = this.timelineFlags.freezeCursor === true;
      const seq = frozen ? (cursor?.seq ?? 0) : (entries.at(-1)?.seqEnd ?? 0);
      return { entries, epoch: this.epoch, window: { maxSeq },
        hasNewer: entries.length > 0 && (frozen ? seq < history.length : (entries.at(-1)?.seqEnd ?? 0) < maxSeq),
        endCursor: entries.length ? { epoch: this.epoch, seq } : null,
        reset: this.timelineFlags.reset ?? false,
        staleCursor: this.timelineFlags.staleCursor ?? false,
        gap: this.timelineFlags.gap ?? false };
    } },
  }) } } as unknown as Parameters<typeof createAgentPort>[0]["api"];
  private clock?: TimerClock;
  readonly snapshot: AgentPort["snapshot"];
  readonly tail: AgentPort["tail"];
  readonly send: AgentPort["send"];
  readonly progress: AgentPort["progress"];
  readonly readTurn: AgentPort["readTurn"];
  readonly permissions: AgentPort["permissions"];
  readonly permissionsRead: AgentPort["permissionsRead"];
  readonly respondPermission: AgentPort["respondPermission"];
  readonly finalReply: AgentPort["finalReply"];
  readonly receiptsSupported: AgentPort["receiptsSupported"];
  constructor(clock?: TimerClock) {
    this.clock = clock;
    const fake = this;
    const port = createAgentPort({
      api: this.api,
      receiptsSupported: () => this.receipts,
      get respondAndWait() {
        return fake.waitSupported
          ? (agentId: string, requestId: string, response: unknown) => fake.respond(agentId, requestId, response, "wait")
          : undefined;
      },
    }, { clock });
    this.snapshot = port.snapshot;
    this.tail = port.tail;
    this.send = port.send;
    this.progress = port.progress;
    this.readTurn = port.readTurn;
    this.permissions = port.permissions;
    this.permissionsRead = port.permissionsRead;
    this.respondPermission = port.respondPermission;
    this.finalReply = port.finalReply;
    this.receiptsSupported = port.receiptsSupported;
  }
  async close() {
    this.closes++;
    for (const reject of this.waiters) reject(Error("Daemon client closed"));
    if (this.closeError) throw this.closeError;
  }
}
