import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import { createNotices } from "../../server/pairing/notices.ts";
import { FakeClock } from "../fakes/fake-clock.ts";
import type { SendResult } from "../../server/core/types.ts";

for (const [kind, code, delays] of [
  ["rate_limited", "FEISHU_RATE_LIMIT", [10000, 3000]],
  ["unknown", "SEND_UNCERTAIN", [1000, 3000]],
] as const) {
  test("R2-three-attempts-stable-uuid-" + kind, async t => {
    const clock = new FakeClock();
    const uuids: string[] = [];
    const warn = t.mock.method(console, "warn", () => {});
    const active = createNotices({ async sendCard(chat, card, uuid): Promise<SendResult> {
      uuids.push(uuid);
      return kind === "unknown" ? { kind } : { kind, retryAfterMs: uuids.length === 1 ? 30000 : null };
    } }, clock, () => true);
    active.notify("A", "notice", "notice:id");
    for (const [i, delay] of delays.entries()) {
      await tick(); clock.advance(delay - 1); await tick();
      assert.equal(uuids.length, i + 1);
      clock.advance(1);
    }
    await tick();
    assert.deepEqual(uuids, Array(3).fill("notice:id:0"));
    assert.deepEqual(warn.mock.calls.map(c => c.arguments.slice(1)), [[code, { operation: "notice" }]]);
    assert.equal(clock.pending, 0);
    await active.stop();
  });
}

test("R2a-hints-evict-oldest-insertion-at-500", async () => {
  const clock = new FakeClock();
  const chats: string[] = [];
  const active = createNotices({ async sendCard(chatId) {
    chats.push(chatId); return { kind: "sent", messageId: "id" };
  } }, clock, () => true);
  for (let i = 0; i <= 500; i++) active.hint(String(i), "hint:" + i);
  active.hint("1", "hint:repeat"); assert.equal(chats.length, 501);
  active.hint("0", "hint:evicted"); assert.equal(chats.length, 502);
  await active.stop();
});
