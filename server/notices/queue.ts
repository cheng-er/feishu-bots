import {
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

// Removes the oldest settled request record until there is room for one more.
// Returns false when every retained request is still queued.
export function pruneRequests(data: GNoticeData, limit = G_NOTICE_REQUEST_LIMIT): boolean {
  while (data.requests.length >= limit) {
    const index = data.requests.findIndex(request => request.result !== "queued");
    if (index < 0) return false;
    data.requests.splice(index, 1);
  }
  return true;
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
