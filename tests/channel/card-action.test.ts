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

test("F5b-06 timeout returns a processing toast and catches late rejection", async () => {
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
    assert.deepEqual(await resultPromise, { toast: { type: "info", content: "正在处理，请稍候…" } });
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

test("F5b-11 sync phase consumes default 2500ms budget", async t => {
  const warn = t.mock.method(console, "warn", () => {});
  const clock = new FakeClock();
  const start = Date.parse(clock.now());
  let settled = false;
  const resultPromise = cardActionHandler(() => {
    clock.advance(600);
    return new Promise(() => {});
  }, { clock })(wireCardAction());
  resultPromise.then(() => {
    settled = true;
  });

  clock.advance(1899);
  await setImmediate();
  assert.equal(settled, false);
  assert.equal(clock.pending, 1);

  clock.advance(1);
  await setImmediate();
  assert.equal(settled, true);
  assert.deepEqual(await resultPromise, { toast: { type: "info", content: "正在处理，请稍候…" } });
  assert.equal(clock.pending, 0);
  assert.equal(Date.parse(clock.now()) - start, 2500);

  const syncThrowClock = new FakeClock();
  const throwResult = await cardActionHandler((() => {
    syncThrowClock.advance(100);
    throw new Error("sync boom");
  }) as unknown as (action: CardAction) => Promise<CardActionResponse>, { clock: syncThrowClock })(wireCardAction());
  assert.deepEqual(throwResult, {});
  assert.equal(syncThrowClock.pending, 0);
  assert.deepEqual(
    warn.mock.calls.map(call => call.arguments),
    [["[feishu-bots]", "INTERNAL", { operation: "feishu.cardAction" }]],
  );
});

test("F5b-12 clock setTimeout and clearTimeout throws never reject or leak unhandledRejection", async t => {
  t.mock.method(console, "warn", () => {});
  let unhandled = 0;
  const onUnhandled = () => {
    unhandled++;
  };
  process.on("unhandledRejection", onUnhandled);
  try {
    const badSetClock: { setTimeout: () => unknown; clearTimeout: () => void } = {
      setTimeout() {
        throw new Error("setTimeout failed");
      },
      clearTimeout() {},
    };
    const deferred1 = Promise.withResolvers<CardActionResponse>();
    const p1 = cardActionHandler(() => deferred1.promise, { clock: badSetClock })(wireCardAction());
    deferred1.resolve({ toast: { type: "info", content: "ok" } });
    assert.deepEqual(await p1, { toast: { type: "info", content: "ok" } });

    const deferred2 = Promise.withResolvers<CardActionResponse>();
    const p2 = cardActionHandler(() => deferred2.promise, { clock: badSetClock })(wireCardAction());
    deferred2.reject(new Error("orphaned onAction rejection"));
    assert.deepEqual(await p2, {});
    await setImmediate();
    await setImmediate();
    assert.equal(unhandled, 0);

    const badClearClock = new FakeClock();
    badClearClock.clearTimeout = () => {
      throw new Error("clearTimeout failed");
    };
    assert.deepEqual(
      await cardActionHandler(async () => ({ toast: { type: "info", content: "ok" } }), {
        clock: badClearClock,
      })(wireCardAction()),
      { toast: { type: "info", content: "ok" } },
    );
    assert.deepEqual(
      await cardActionHandler(async () => {
        throw new Error("onAction failed");
      }, { clock: badClearClock })(wireCardAction()),
      {},
    );
    badClearClock.advance(2500);
    await setImmediate();
    await setImmediate();
    assert.equal(unhandled, 0);
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});

test("F5b-13 late fulfillment does not read fields and late rejection logs one INTERNAL", async t => {
  const warn = t.mock.method(console, "warn", () => {});
  let unhandled = 0;
  const onUnhandled = () => {
    unhandled++;
  };
  process.on("unhandledRejection", onUnhandled);
  try {
    const clock = new FakeClock();
    const deferred1 = Promise.withResolvers<CardActionResponse>();
    const p1 = cardActionHandler(() => deferred1.promise, { clock, budgetMs: 100 })(wireCardAction());
    clock.advance(100);
    assert.deepEqual(await p1, { toast: { type: "info", content: "正在处理，请稍候…" } });

    let toastReads = 0;
    let cardReads = 0;
    deferred1.resolve({
      get toast() {
        toastReads++;
        return { type: "info", content: "late" };
      },
      get card() {
        cardReads++;
        return { type: "raw", data: { schema: "2.0" } };
      },
    } as unknown as CardActionResponse);
    await setImmediate();
    await setImmediate();
    assert.equal(toastReads, 0);
    assert.equal(cardReads, 0);
    assert.equal(warn.mock.calls.length, 0);
    assert.equal(unhandled, 0);

    const deferred2 = Promise.withResolvers<CardActionResponse>();
    const p2 = cardActionHandler(() => deferred2.promise, { clock, budgetMs: 100 })(wireCardAction());
    clock.advance(100);
    assert.deepEqual(await p2, { toast: { type: "info", content: "正在处理，请稍候…" } });
    assert.equal(warn.mock.calls.length, 0);

    deferred2.reject(new Error("late failure"));
    await setImmediate();
    await setImmediate();
    assert.equal(unhandled, 0);
    assert.deepEqual(
      warn.mock.calls.map(call => call.arguments),
      [["[feishu-bots]", "INTERNAL", { operation: "feishu.cardAction" }]],
    );
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});

test("F5b-14 response fields are read once and keep original data reference", async () => {
  let dataReads = 0;
  const firstData = { schema: "2.0" };
  const card = {
    type: "raw",
    get data() {
      return ++dataReads === 1 ? firstData : "invalid card data";
    },
  };
  const resultA = await cardActionHandler(async () => ({ card }) as unknown as CardActionResponse)(wireCardAction());
  assert.equal(dataReads, 1);
  assert.deepEqual(resultA, { card: { type: "raw", data: firstData } });
  assert.equal((resultA as CardActionResponse).card?.data, firstData);

  const reads = { toast: 0, toastType: 0, toastContent: 0, card: 0, cardType: 0, cardData: 0 };
  const cardData = { schema: "2.0", header: { title: "ok" } };
  const onceResponse = {
    get toast() {
      if (++reads.toast > 1) return { type: "warn", content: 0 };
      return {
        get type() {
          return ++reads.toastType === 1 ? "info" : "warn";
        },
        get content() {
          return ++reads.toastContent === 1 ? "ok" : 123;
        },
      };
    },
    get card() {
      if (++reads.card > 1) return { type: "template", data: "bad" };
      return {
        get type() {
          return ++reads.cardType === 1 ? "raw" : "template";
        },
        get data() {
          return ++reads.cardData === 1 ? cardData : "bad";
        },
      };
    },
  };
  const resultB = await cardActionHandler(async () => onceResponse as unknown as CardActionResponse)(
    wireCardAction(),
  );
  assert.deepEqual(reads, { toast: 1, toastType: 1, toastContent: 1, card: 1, cardType: 1, cardData: 1 });
  assert.deepEqual(resultB, {
    toast: { type: "info", content: "ok" },
    card: { type: "raw", data: cardData },
  });
  assert.equal((resultB as CardActionResponse).card?.data, cardData);
});

test("F5b-15 default budget times out at 2500ms without explicit budgetMs", async () => {
  const clock = new FakeClock();
  let settled = false;
  const resultPromise = cardActionHandler(() => new Promise(() => {}), { clock })(wireCardAction());
  resultPromise.then(() => {
    settled = true;
  });

  clock.advance(2499);
  await setImmediate();
  assert.equal(settled, false);
  assert.equal(clock.pending, 1);

  clock.advance(1);
  await setImmediate();
  assert.equal(settled, true);
  assert.deepEqual(await resultPromise, { toast: { type: "info", content: "正在处理，请稍候…" } });
  assert.equal(clock.pending, 0);
});

test("F5b-16 getter throwing after timeout does not log INTERNAL", async t => {
  const warn = t.mock.method(console, "warn", () => {});
  const clock = new FakeClock();
  const nestedSuccess = {
    get toast() {
      clock.advance(100);
      throw new Error("response getter after timeout");
    },
  };
  const result = await cardActionHandler(async () => nestedSuccess as unknown as CardActionResponse, {
    clock,
    budgetMs: 100,
  })(wireCardAction());
  await setImmediate();
  await setImmediate();
  assert.deepEqual(result, { toast: { type: "info", content: "正在处理，请稍候…" } });
  assert.equal(warn.mock.calls.length, 0);
  assert.equal(clock.pending, 0);
});

test("P025-M-CA1 normalizeCardAction forwards string action.option and keeps non-option callbacks identical", async () => {
  const lark = await loadLark();
  const dispatcher = new lark.EventDispatcher({ loggerLevel: lark.LoggerLevel.error });
  const received: CardAction[] = [];
  dispatcher.register({
    "card.action.trigger": cardActionHandler(async action => {
      received.push(action);
      return { toast: { type: "info", content: "ok" } };
    }),
  });
  const overflowEvent = {
    schema: "2.0",
    header: { event_id: "evt_ov", event_type: "card.action.trigger" },
    event: {
      operator: { open_id: "ou_1" },
      action: { value: { action: "more", appId: "cli_1", generation: "g1" }, tag: "overflow", option: "disable" },
      context: { open_message_id: "om_1", open_chat_id: "oc_1" },
    },
  };
  await dispatcher.invoke(overflowEvent, { needCheck: false });
  assert.deepEqual(received, [
    {
      operatorOpenId: "ou_1",
      chatId: "oc_1",
      messageId: "om_1",
      value: { action: "more", appId: "cli_1", generation: "g1" },
      option: "disable",
    },
  ]);

  // Boundary: callbacks without option or with non-string option must not gain an option key.
  const plain = normalizeCardAction(wireCardAction());
  assert.deepEqual(plain, {
    operatorOpenId: "ou_1",
    chatId: "oc_1",
    messageId: "om_1",
    value: { fb: 1, a: "ap_x", n: "n", c: "allow" },
  });
  assert.equal(Object.hasOwn(plain!, "option"), false);

  const nonStringOption = normalizeCardAction({
    operator: { open_id: "ou_1" },
    action: { value: { action: "more" }, tag: "overflow", option: 42 },
    context: { open_message_id: "om_1", open_chat_id: "oc_1" },
  });
  assert.equal(Object.hasOwn(nonStringOption!, "option"), false);
});
