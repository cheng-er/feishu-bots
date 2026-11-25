import {
  G_NOTICE_EVENT_LIMIT,
  G_NOTICE_MAX_PENDING,
  G_NOTICE_REQUEST_LIMIT,
  type GNoticeData,
  type GNoticeQueueItem,
  type GNoticeRequest,
} from "../../shared/g-events.ts";

export type NoticeScope = {
  appId: string;
  agentId: string;
  chatId: string;
  boundAt: string;
};

export function sameScope(left: NoticeScope, right: NoticeScope): boolean {
  return left.appId === right.appId && left.agentId === right.agentId &&
    left.chatId === right.chatId && left.boundAt === right.boundAt;
}

export function findRequest(data: GNoticeData, scope: NoticeScope, requestId: string): GNoticeRequest | undefined {
  return data.requests.find(request => request.requestId === requestId && sameScope(request, scope));
}

export function pendingCount(data: GNoticeData, scope: NoticeScope): number {
  return data.items.filter(item => sameScope(item, scope)).length;
}

// Drops only expired request results. Live results are never forgotten for
// capacity; a full table rejects the new request instead.
export function pruneRequests(data: GNoticeData, nowMs: number, limit = G_NOTICE_REQUEST_LIMIT): boolean {
  const pending = new Set(data.items
    .filter(item => item.origin === "tool")
    .map(item => JSON.stringify([item.appId, item.agentId, item.chatId, item.boundAt, item.originId])));
  data.requests = data.requests.filter(request =>
    Date.parse(request.expiresAt) > nowMs ||
    pending.has(JSON.stringify([request.appId, request.agentId, request.chatId, request.boundAt, request.requestId])));
  return data.requests.length < limit;
}

export function findEventJournal(data: GNoticeData, key: string) {
  return data.events.find(entry => entry.key === key);
}

// Expired event IDs may be forgotten. Live IDs stay until their event expiry;
// a full table refuses the new event rather than evicting a live ID.
export function pruneEventJournal(data: GNoticeData, nowMs: number, limit = G_NOTICE_EVENT_LIMIT): boolean {
  data.events = data.events.filter(entry => Date.parse(entry.expiresAt) > nowMs);
  return data.events.length < limit;
}

export function settleEvicted(data: GNoticeData, evicted: GNoticeQueueItem | null) {
  if (!evicted || evicted.origin !== "tool") return;
  const request = findRequest(data, evicted, evicted.originId);
  if (!request) return;
  request.result = "rejected";
  request.code = "G_BUSY";
  request.retryAfterMs = null;
}

export type EnqueueNoticeResult =
  | { ok: true; evicted: GNoticeQueueItem | null }
  | { ok: false; code: "G_BUSY" };

// One binding holds at most 200 unnotified items. The oldest pending item is
// dropped; an item already handed to the channel is never evicted.
export function enqueueNotice(
  data: GNoticeData,
  item: Omit<GNoticeQueueItem, "seq">,
  maxPending = G_NOTICE_MAX_PENDING,
): EnqueueNoticeResult {
  let evicted: GNoticeQueueItem | null = null;
  if (pendingCount(data, item) >= maxPending) {
    const candidate = data.items
      .filter(row => row.status === "pending" && sameScope(row, item))
      .sort((left, right) => left.seq - right.seq)[0];
    if (!candidate) return { ok: false, code: "G_BUSY" };
    data.items = data.items.filter(row => row.id !== candidate.id);
    evicted = candidate;
  }
  data.seq += 1;
  data.items.push({ ...item, seq: data.seq });
  return { ok: true, evicted };
}
