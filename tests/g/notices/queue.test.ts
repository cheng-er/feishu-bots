import assert from "node:assert/strict";
import test from "node:test";
import { emptyNoticeData, G_NOTICE_MAX_PENDING, type GNoticeQueueItem } from "../../../shared/g-events.ts";
import { enqueueNotice, pendingCount, pruneRequests } from "../../../server/notices/queue.ts";

const scope = { appId: "cli_example", agentId: "agent-q", chatId: "chat-q", boundAt: "2026-01-01T00:00:00.000Z" };
const now = "2026-01-01T00:00:00.000Z";
const hex = (value: number) => value.toString(16).padStart(32, "0");

function item(index: number, patch: Partial<GNoticeQueueItem> = {}): Omit<GNoticeQueueItem, "seq"> {
  return {
    id: hex(index + 1), ...scope, origin: "tool", originId: "request-" + index,
    text: "Synthetic notice", status: "pending", attempts: 0, nextAt: now, createdAt: now, ...patch,
  };
}

test("G6-04a a 201st pending notice evicts the oldest pending item for that binding only", () => {
  const data = emptyNoticeData();
  for (let index = 0; index < G_NOTICE_MAX_PENDING; index++) {
    assert.equal(enqueueNotice(data, item(index)).ok, true);
  }
  const other = { ...scope, agentId: "agent-other", chatId: "chat-other" };
  assert.equal(enqueueNotice(data, item(1000, other)).ok, true);
  assert.equal(pendingCount(data, scope), G_NOTICE_MAX_PENDING);
  assert.equal(pendingCount(data, other), 1);
  const oldest = data.items.find(row => row.seq === 1)!;
  const eviction = enqueueNotice(data, item(2000));
  assert.equal(eviction.ok, true);
  assert.equal(eviction.ok ? eviction.evicted?.id : null, oldest.id);
  assert.equal(data.items.some(row => row.id === oldest.id), false);
  assert.equal(data.items.some(row => row.originId === "request-2000"), true);
  assert.equal(pendingCount(data, scope), G_NOTICE_MAX_PENDING);
  assert.equal(pendingCount(data, other), 1);
});

test("G6-04b an in-flight notice is never evicted and a full all-sending queue rejects the new item", () => {
  const data = emptyNoticeData();
  for (let index = 0; index < G_NOTICE_MAX_PENDING - 1; index++) {
    enqueueNotice(data, item(index));
  }
  enqueueNotice(data, item(5000, { status: "sending" }));
  assert.equal(enqueueNotice(data, item(5001)).ok, true);
  assert.equal(data.items.some(row => row.originId === "request-5000"), true);
  assert.equal(data.items.length, G_NOTICE_MAX_PENDING);

  const sendingOnly = emptyNoticeData();
  for (let index = 0; index < G_NOTICE_MAX_PENDING; index++) {
    enqueueNotice(sendingOnly, item(index, { status: "sending" }));
  }
  assert.deepEqual(enqueueNotice(sendingOnly, item(6000)), { ok: false, code: "G_BUSY" });
  assert.equal(sendingOnly.items.length, G_NOTICE_MAX_PENDING);
});

test("G6-04c expired requests are pruned while live results are never forgotten for capacity", () => {
  const now = Date.parse("2026-01-01T00:00:00.000Z");
  const data = emptyNoticeData();
  const request = (index: number, expiresAt: string, result: "queued" | "confirmed" = "confirmed") => ({
    ...scope, requestId: "10000000-0000-4000-8000-" + String(index).padStart(12, "0"),
    fingerprint: "a".repeat(64), result, code: null, retryAfterMs: null, expiresAt,
  });
  const live = "2026-01-02T00:00:00.000Z";
  const expired = "2025-12-31T23:59:59.000Z";
  for (let index = 0; index < 1999; index++) data.requests.push(request(index, live));
  assert.equal(pruneRequests(data, now), true);
  assert.equal(data.requests.length, 1999);
  data.requests.push(request(1999, live));
  assert.equal(pruneRequests(data, now), false, "full live table refuses the new request");
  assert.equal(data.requests.length, 2000);

  data.requests.push(request(3000, expired));
  assert.equal(pruneRequests(data, now), false);
  assert.equal(data.requests.length, 2000);
  assert.equal(data.requests.some(row => row.expiresAt === expired), false);
});
