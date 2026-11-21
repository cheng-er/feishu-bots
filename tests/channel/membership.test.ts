import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { FeishuChannel } from "../../server/channel/feishu/feishu-channel.ts";
import { normalizeMembership } from "../../server/channel/feishu/normalize.ts";
import { loadLark } from "../../server/channel/feishu/runtime-loader.ts";
import { FakeLark, wireMembership } from "../fakes/fake-lark.ts";

const added = "im.chat.member.bot.added_v1";
const deleted = "im.chat.member.bot.deleted_v1";
const credentials = { appId: "cli_0000000000000001", appSecret: "test" };
const unexpectedMessage = async () => assert.fail("membership delivered as message");

test("M1-real-sdk-flattens-v2-membership", async () => {
  const lark = await loadLark();
  const dispatcher = new lark.EventDispatcher({ loggerLevel: lark.LoggerLevel.error });
  const received: unknown[] = [];
  dispatcher.register({ [added]: event => {
    received.push([event.event_id, event.chat_id, event.event_type, event.operator_id?.open_id]);
  } });
  await dispatcher.invoke(wireMembership(added, "id-1", "chat-1"), { needCheck: false });
  assert.deepEqual(received, [["id-1", "chat-1", added, "operator"]]);
});

test("M1-reads-v2-envelope-and-optional-operator", () => {
  const wire = wireMembership(deleted, "id-2", "chat-2");
  const { operator_id, ...event } = wire.event;
  assert.deepEqual(normalizeMembership({ header: wire.header, event }), {
    eventId: "id-2", kind: "bot_removed", chatId: "chat-2", operatorOpenId: null,
  });
});

test("M1-rejects-missing-ids-and-invalid-types-with-diagnostic", t => {
  const warn = t.mock.method(console, "warn", () => {});
  const raw = { event_type: added, event_id: "id", chat_id: "chat" };
  for (const change of [
    { event_id: undefined }, { chat_id: undefined }, { event_type: "im.message.receive_v1" },
    { event_id: 1 }, { chat_id: 1 }, { event_type: 1 },
  ]) {
    warn.mock.resetCalls();
    assert.equal(normalizeMembership({ ...raw, ...change }), null);
    assert.deepEqual(warn.mock.calls.map(call => call.arguments), [
      ["[feishu-bots]", "FEISHU_REJECTED", { reason: "event_shape" }],
    ]);
  }
});

test("M1-M2-M3-M4-registers-together-and-delivers-both-kinds-through-sdk", async t => {
  const fake = new FakeLark();
  const dispatcher = fake.deps.createDispatcher();
  const register = t.mock.method(dispatcher, "register");
  const channel = new FeishuChannel(credentials, { ...fake.deps, createDispatcher: () => dispatcher });
  t.after(() => channel.stop());
  const received: unknown[] = [];
  await channel.start(unexpectedMessage, async event => { received.push(event); });
  assert.deepEqual(register.mock.calls.map(call => Object.keys(call.arguments[0]).sort()), [
    [added, deleted, "im.message.receive_v1"].sort(),
  ]);
  await fake.invokeMembership(added, "id-1", "chat-1");
  await fake.invokeMembership(deleted, "id-2", "chat-2");
  const wire = wireMembership(added, "id-3", "chat-3");
  const { operator_id, ...event } = wire.event;
  await fake.invoke({ ...wire, event });
  assert.deepEqual(received, [
    { kind: "bot_added", eventId: "id-1", chatId: "chat-1", operatorOpenId: "operator" },
    { kind: "bot_removed", eventId: "id-2", chatId: "chat-2", operatorOpenId: "operator" },
    { kind: "bot_added", eventId: "id-3", chatId: "chat-3", operatorOpenId: null },
  ]);
});

test("M2-membership-awaits-handler", async t => {
  const fake = new FakeLark();
  const channel = new FeishuChannel(credentials, fake.deps);
  t.after(() => channel.stop());
  const entered = Promise.withResolvers<void>();
  const persisted = Promise.withResolvers<void>();
  await channel.start(unexpectedMessage, async () => {
    entered.resolve();
    await persisted.promise;
  });
  let acknowledged = false;
  const receipt = fake.invokeMembership(added, "id", "chat").then(() => { acknowledged = true; });
  await entered.promise;
  await setImmediate();
  assert.equal(acknowledged, false);
  persisted.resolve();
  await receipt;
  assert.equal(acknowledged, true);
});

test("M2-propagates-handler-error-and-acks-malformed-event", async t => {
  const warn = t.mock.method(console, "warn", () => {});
  const fake = new FakeLark();
  const channel = new FeishuChannel(credentials, fake.deps);
  t.after(() => channel.stop());
  const failure = new Error("persist failed");
  await channel.start(unexpectedMessage, async () => { throw failure; });
  await assert.rejects(fake.invokeMembership(deleted, "id", "chat"), err => err === failure);
  const wire = wireMembership(deleted, "id", "chat");
  await fake.invoke({ ...wire, event: {} });
  assert.deepEqual(warn.mock.calls.at(-1)?.arguments, ["[feishu-bots]", "FEISHU_REJECTED", { reason: "event_shape" }]);
});

test("M2-acks-without-handler-and-rejects-late-delivery-after-stop", async () => {
  const fake = new FakeLark();
  const channel = new FeishuChannel(credentials, fake.deps);
  await channel.start(unexpectedMessage);
  const deliverLate = fake.captureDelivery();
  try {
    await fake.invokeMembership(added, "id-1", "chat");
    await fake.invokeMembership(deleted, "id-2", "chat");
  } finally {
    await channel.stop();
  }
  await assert.rejects(deliverLate(wireMembership(added, "id-3", "chat")), /Feishu channel stopped/);
});

test("M1-R3-malformed-optional-operator-becomes-null", () => {
  const wire = wireMembership(deleted, "id", "chat");
  for (const operator_id of ["str", { open_id: "" }, { open_id: 42 }]) {
    const event = normalizeMembership({ ...wire.header, ...wire.event, operator_id });
    assert.deepEqual(event, { kind: "bot_removed", eventId: "id", chatId: "chat", operatorOpenId: null });
  }
});
