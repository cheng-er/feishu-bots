import assert from "node:assert/strict";
import test from "node:test";
import { FeishuChannel } from "../../server/channel/feishu/feishu-channel.ts";
import type { CardAction, MembershipEvent, NormalizedMessage } from "../../server/core/types.ts";
import { FakeLark, wireCardAction, wireEvent } from "../fakes/fake-lark.ts";

const credentials = { appId: "cli_0000000000000001", appSecret: "test" };

function textMessageEvent(text = "hello", messageId = "in-1", chatId = "group-1") {
  return {
    sender: { sender_id: { open_id: "owner" }, sender_type: "user" },
    message: {
      message_id: messageId,
      chat_id: chatId,
      chat_type: "group",
      create_time: "1700000000000",
      message_type: "text",
      content: JSON.stringify({ text }),
    },
  };
}

test("F5f-01 start registers card.action.trigger and returns handler response", async t => {
  const fake = new FakeLark();
  const channel = new FeishuChannel(credentials, fake.deps);
  t.after(() => channel.stop());

  const received: CardAction[] = [];
  await channel.start(
    async () => {},
    undefined,
    undefined,
    async action => {
      received.push(action);
      return { toast: { type: "info", content: "ok" } };
    },
  );

  const raw = wireCardAction({ fb: 1 });
  assert.deepEqual(raw.event.context, { open_chat_id: "chat", open_message_id: "om_1" });
  assert.equal(Object.hasOwn(raw.event, "open_chat_id"), false);
  assert.equal(Object.hasOwn(raw.event, "open_message_id"), false);
  const result = await fake.invoke(raw);
  assert.deepEqual(received, [
    { operatorOpenId: "owner", chatId: "chat", messageId: "om_1", value: { fb: 1 } },
  ]);
  assert.deepEqual(result, { toast: { type: "info", content: "ok" } });
});

test("F5f-02 omitting onCardAction leaves card.action.trigger unregistered and keeps message and membership working", async t => {
  const fake = new FakeLark();
  const registeredKeys: string[][] = [];
  const channel = new FeishuChannel(credentials, {
    ...fake.deps,
    createDispatcher: () => {
      const dispatcher = fake.deps.createDispatcher();
      const origRegister = dispatcher.register.bind(dispatcher);
      dispatcher.register = handlers => {
        registeredKeys.push(Object.keys(handlers));
        return origRegister(handlers);
      };
      return dispatcher;
    },
  });
  t.after(() => channel.stop());

  const messages: NormalizedMessage[] = [];
  const memberships: MembershipEvent[] = [];
  await channel.start(
    async message => {
      messages.push(message);
    },
    async event => {
      memberships.push(event);
    },
  );

  assert.equal(registeredKeys.length, 1);
  assert.ok(!registeredKeys[0].includes("card.action.trigger"));
  assert.deepEqual([...registeredKeys[0]].sort(), [
    "im.chat.member.bot.added_v1",
    "im.chat.member.bot.deleted_v1",
    "im.message.receive_v1",
  ]);

  await assert.doesNotReject(() => fake.invoke(wireCardAction({ fb: 1 })));

  await fake.invoke(wireEvent(textMessageEvent("hi")));
  await fake.invokeMembership("im.chat.member.bot.added_v1", "evt-m1", "chat-1");

  assert.deepEqual(messages, [
    {
      messageId: "in-1",
      chatId: "group-1",
      chatType: "group",
      senderOpenId: "owner",
      senderType: "user",
      text: "hi",
      mentions: [],
      createdAt: "1700000000000",
    },
  ]);
  assert.deepEqual(memberships, [
    {
      eventId: "evt-m1",
      kind: "bot_added",
      chatId: "chat-1",
      operatorOpenId: "operator",
    },
  ]);
});

test("F5f-03 late card action delivery after stop returns empty object without calling handler", async t => {
  const fake = new FakeLark();
  const channel = new FeishuChannel(credentials, fake.deps);
  t.after(() => channel.stop());

  let calls = 0;
  await channel.start(
    async () => {},
    undefined,
    undefined,
    async () => {
      calls++;
      return { toast: { type: "info", content: "ok" } };
    },
  );

  const deliverLate = fake.captureDelivery();
  await channel.stop();

  const result = await deliverLate(wireCardAction({ fb: 1 }));
  assert.deepEqual(result, {});
  assert.equal(calls, 0);
});

test("F5f-04 rejected onCardAction returns empty object without throwing", async t => {
  const warn = t.mock.method(console, "warn", () => {});
  const fake = new FakeLark();
  const channel = new FeishuChannel(credentials, fake.deps);
  t.after(() => channel.stop());

  await channel.start(
    async () => {},
    undefined,
    undefined,
    async () => {
      throw new Error("boom");
    },
  );

  const result = await fake.invoke(wireCardAction({ fb: 1 }));
  assert.deepEqual(result, {});
  assert.deepEqual(
    warn.mock.calls.map(call => call.arguments),
    [["[feishu-bots]", "INTERNAL", { operation: "feishu.cardAction" }]],
  );
});

test("F5f-05 message and card action callbacks coexist without interfering", async t => {
  const fake = new FakeLark();
  const channel = new FeishuChannel(credentials, fake.deps);
  t.after(() => channel.stop());

  const messages: NormalizedMessage[] = [];
  const actions: CardAction[] = [];
  await channel.start(
    async message => {
      messages.push(message);
    },
    undefined,
    undefined,
    async action => {
      actions.push(action);
      return { toast: { type: "info", content: "handled" } };
    },
  );

  await fake.invoke(wireEvent(textMessageEvent("hello")));
  const cardResult = await fake.invoke(
    wireCardAction({ fb: 1 }, { openId: "u-2", chatId: "chat-2", messageId: "om_2", eventId: "card-2" }),
  );

  assert.equal(messages.length, 1);
  assert.equal(messages[0]?.text, "hello");
  assert.equal(actions.length, 1);
  assert.deepEqual(actions, [
    { operatorOpenId: "u-2", chatId: "chat-2", messageId: "om_2", value: { fb: 1 } },
  ]);
  assert.deepEqual(cardResult, { toast: { type: "info", content: "handled" } });
});
