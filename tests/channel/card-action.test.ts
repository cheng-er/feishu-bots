import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import {
  CARD_ACTION_BUDGET_MS,
  cardActionHandler,
  normalizeCardAction,
} from "../../server/channel/feishu/card-action.ts";
import { loadLark } from "../../server/channel/feishu/runtime-loader.ts";
import type { CardAction, CardActionResponse } from "../../server/core/types.ts";
import { FakeClock } from "../fakes/fake-clock.ts";

function wireCardAction(value: unknown = { fb: 1, a: "ap_x", n: "n", c: "allow" }) {
  return {
    schema: "2.0",
    header: {
      event_id: "evt_1",
      event_type: "card.action.trigger",
      create_time: "1700000000000",
      token: "test-token",
      app_id: "test-app",
      tenant_key: "test-tenant",
    },
    event: {
      operator: { open_id: "ou_1", user_id: "u_1", union_id: "un_1" },
      token: "action-token",
      action: { value, tag: "button" },
      context: { open_message_id: "om_1", open_chat_id: "oc_1" },
    },
  };
}

test("F5b-01 real SDK delivers card.action.trigger and returns toast", async () => {
  const lark = await loadLark();
  const dispatcher = new lark.EventDispatcher({ loggerLevel: lark.LoggerLevel.error });
  const received: CardAction[] = [];
  dispatcher.register({
    "card.action.trigger": cardActionHandler(async action => {
      received.push(action);
      return { toast: { type: "info", content: "ok" } };
    }),
  });
  const result = await dispatcher.invoke(wireCardAction(), { needCheck: false });
  assert.deepEqual(received, [
    { operatorOpenId: "ou_1", chatId: "oc_1", messageId: "om_1", value: { fb: 1, a: "ap_x", n: "n", c: "allow" } },
  ]);
  assert.deepEqual(result, { toast: { type: "info", content: "ok" } });
});

test("F5b-02 real SDK strips extra fields from card response", async () => {
  const lark = await loadLark();
  const dispatcher = new lark.EventDispatcher({ loggerLevel: lark.LoggerLevel.error });
  dispatcher.register({
    "card.action.trigger": cardActionHandler(async () => {
      return { card: { type: "raw", data: { schema: "2.0" } }, extra: 1 } as unknown as CardActionResponse;
    }),
  });
  const result = await dispatcher.invoke(wireCardAction(), { needCheck: false });
  assert.deepEqual(result, { card: { type: "raw", data: { schema: "2.0" } } });
});

test("F5b-03 normalizeCardAction handles flattened, envelope, and top-level ids", () => {
  const wire = wireCardAction();
  const flattened = { ...wire.header, ...wire.event };
  const expected: CardAction = {
    operatorOpenId: "ou_1",
    chatId: "oc_1",
    messageId: "om_1",
    value: { fb: 1, a: "ap_x", n: "n", c: "allow" },
  };
  assert.deepEqual(normalizeCardAction(flattened), expected);
  assert.deepEqual(normalizeCardAction(wire), expected);

  const topLevel = {
    operator: { open_id: "ou_1" },
    action: { value: { k: 1 }, tag: "button" },
    open_chat_id: "oc_top",
    open_message_id: "om_top",
  };
  assert.deepEqual(normalizeCardAction(topLevel), {
    operatorOpenId: "ou_1",
    chatId: "oc_top",
    messageId: "om_top",
    value: { k: 1 },
  });
});

test("F5b-04 normalizeCardAction returns null for invalid payloads", () => {
  const invalidPayloads: unknown[] = [
    null,
    "x",
    { action: { value: 1 }, context: { open_chat_id: "oc_1", open_message_id: "om_1" } },
    { operator: { open_id: "" }, action: { value: 1 }, context: { open_chat_id: "oc_1", open_message_id: "om_1" } },
    { operator: { open_id: "ou_1" }, action: { value: 1 }, context: { open_message_id: "om_1" } },
    { operator: { open_id: "ou_1" }, action: { value: 1 }, context: { open_chat_id: "oc_1" } },
    { operator: { open_id: "ou_1" }, context: { open_chat_id: "oc_1", open_message_id: "om_1" } },
    { operator: { open_id: "ou_1" }, action: null, context: { open_chat_id: "oc_1", open_message_id: "om_1" } },
    { operator: { open_id: "ou_1" }, action: "button", context: { open_chat_id: "oc_1", open_message_id: "om_1" } },
    { operator: { open_id: "ou_1" }, action: [], context: { open_chat_id: "oc_1", open_message_id: "om_1" } },
  ];
  for (const payload of invalidPayloads) {
    assert.equal(normalizeCardAction(payload), null);
  }
});

test("F5b-05 normalizeCardAction preserves undefined value without returning null", () => {
  const payload = {
    operator: { open_id: "ou_1" },
    action: { tag: "button" },
    context: { open_chat_id: "oc_1", open_message_id: "om_1" },
  };
  const normalized = normalizeCardAction(payload);
  assert.deepEqual(normalized, {
    operatorOpenId: "ou_1",
    chatId: "oc_1",
    messageId: "om_1",
    value: undefined,
  });
  assert.equal(normalized?.value, undefined);
});

test("F5b-06 timeout returns empty object and catches late rejection", async () => {
  assert.equal(CARD_ACTION_BUDGET_MS, 2500);
  const clock = new FakeClock();
  let unhandled = 0;
  const onUnhandled = () => {
    unhandled++;
  };
  process.on("unhandledRejection", onUnhandled);
  try {
    const deferred = Promise.withResolvers<CardActionResponse>();
    const handler = cardActionHandler(() => deferred.promise, { clock, budgetMs: 100 });
    const resultPromise = handler(wireCardAction());
    assert.equal(clock.pending, 1);
    clock.advance(100);
    assert.deepEqual(await resultPromise, {});
    assert.equal(clock.pending, 0);

    deferred.reject(new Error("late failure"));
    await setImmediate();
    await setImmediate();
    assert.equal(unhandled, 0);

    const fastHandler = cardActionHandler(async () => ({ toast: { type: "info", content: "fast" } }), {
      clock,
      budgetMs: 100,
    });
    assert.deepEqual(await fastHandler(wireCardAction()), { toast: { type: "info", content: "fast" } });
    assert.equal(clock.pending, 0);
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});

test("F5b-07 handler errors return empty object and log INTERNAL diagnostic", async t => {
  const warn = t.mock.method(console, "warn", () => {});

  const rejectHandler = cardActionHandler(async () => {
    throw new Error("async boom");
  });
  assert.deepEqual(await rejectHandler(wireCardAction()), {});
  assert.deepEqual(
    warn.mock.calls.map(call => call.arguments),
    [["[feishu-bots]", "INTERNAL", { operation: "feishu.cardAction" }]],
  );

  warn.mock.resetCalls();
  const throwHandler = cardActionHandler((() => {
    throw new Error("sync boom");
  }) as unknown as (action: CardAction) => Promise<CardActionResponse>);
  assert.deepEqual(await throwHandler(wireCardAction()), {});
  assert.deepEqual(
    warn.mock.calls.map(call => call.arguments),
    [["[feishu-bots]", "INTERNAL", { operation: "feishu.cardAction" }]],
  );
});

test("F5b-08 response sanitization drops invalid fields and preserves valid toast and card", async () => {
  const invalidResponses: unknown[] = [
    { toast: { type: "warn", content: "warning" } },
    { toast: { type: "info", content: 123 } },
    { card: { type: "template", data: { schema: "2.0" } } },
    { card: { type: "raw", data: "not-an-object" } },
    { card: { type: "raw", data: null } },
    { card: { type: "raw", data: [] } },
  ];
  for (const response of invalidResponses) {
    const handler = cardActionHandler(async () => response as CardActionResponse);
    assert.deepEqual(await handler(wireCardAction()), {});
  }

  const bothValidHandler = cardActionHandler(async () => ({
    toast: { type: "error", content: "denied" },
    card: { type: "raw", data: { schema: "2.0" } },
  }));
  assert.deepEqual(await bothValidHandler(wireCardAction()), {
    toast: { type: "error", content: "denied" },
    card: { type: "raw", data: { schema: "2.0" } },
  });

  const partialHandler = cardActionHandler(async () => ({
    toast: { type: "warn", content: "drop" } as unknown as CardActionResponse["toast"],
    card: { type: "raw", data: { schema: "2.0" } },
  }));
  assert.deepEqual(await partialHandler(wireCardAction()), {
    card: { type: "raw", data: { schema: "2.0" } },
  });
});

test("F5b-09 invalid payload does not call onAction", async () => {
  let calls = 0;
  const handler = cardActionHandler(async () => {
    calls++;
    return { toast: { type: "info", content: "should-not-run" } };
  });
  for (const invalid of [null, "x", { event: {} }]) {
    assert.deepEqual(await handler(invalid), {});
  }
  assert.equal(calls, 0);
});
