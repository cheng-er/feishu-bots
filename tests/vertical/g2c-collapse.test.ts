import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { statusCardUuid } from "../../server/core/status-card.ts";
import { createRuntime } from "../../server/runtime.ts";
import { writeAppSecret } from "../../server/store/secret-store.ts";
import { StateStore } from "../../server/store/state-store.ts";
import { preferences } from "../../shared/settings.ts";
import type { Job, PluginState } from "../../shared/state.ts";
import { FakeClock } from "../fakes/fake-clock.ts";
import { FakeLarkHttp } from "../fakes/fake-lark-http.ts";
import { wireEvent, type CardkitCall } from "../fakes/fake-lark.ts";
import { FakePaseo } from "../fakes/fake-paseo.ts";
import { FakeSettings } from "../fakes/fake-settings.ts";

const binding = { chatId: "chat", agentId: "agent", ownerOpenId: "owner", boundAt: "2026-01-01T00:00:00.000Z" };

function seededJob(now: string): Job {
  return {
    id: "m_resume",
    chatId: "chat",
    agentId: "agent",
    text: "please work",
    createdAt: now,
    dispatch: "sent",
    after: { epoch: "e", seq: 1 },
    reply: {
      text: "already delivered",
      state: "sent",
      attempts: 1,
      cardsSent: 1,
      nextAt: now,
      code: null,
      messageId: "om_reply",
      outcome: "reply",
    },
    card: {
      messageId: "om_card",
      shown: { kind: "done", endedAt: now },
      attempts: 0,
      nextAt: now,
      closed: true,
      cardId: "card_1",
    },
  };
}

async function setup(t: TestContext, options: { streaming?: true | "default"; jobs?: Job[] } = {}) {
  const root = await mkdtemp(join(tmpdir(), "feishu-g2c-collapse-"));
  const clock = new FakeClock();
  const paseo = new FakePaseo(clock);
  paseo.finish = "timeout";
  paseo.responseItems = [];
  const lark = new FakeLarkHttp();
  const feishu = await lark.install(t);
  const settings = new FakeSettings("en");
  const store = new StateStore({ root });
  await store.load();
  await store.update(draft => {
    draft.bindings.push({ ...binding, boundAt: clock.now() });
    draft.jobs.push(...(options.jobs ?? []));
  });
  await store.close();
  await writeAppSecret(root, { appId: "cli_0000000000000002", appSecret: "fixture" });

  const make = () => createRuntime({
    home: root, root, clock, connect: async () => paseo, feishu,
    preferences: settings.registerSettings(preferences), timeZone: "Asia/Shanghai",
    ...(options.streaming === true ? { streaming: true } : {}),
  });
  let runtime = make();
  t.after(async () => {
    await runtime.stop();
    await rm(root, { recursive: true, force: true });
  });
  await runtime.start();

  async function until(condition: () => boolean | Promise<boolean>, label: string, stepMs = 0) {
    const end = performance.now() + 5000;
    while (!(await condition()) && performance.now() < end) {
      clock.advance(stepMs);
      await delay(20);
    }
    assert.ok(await condition(), label + " (CardKit: " + lark.cardkitCalls.map(call => call.op).join(", ") + ")");
  }
  async function advanceUntil(condition: () => boolean | Promise<boolean>, label: string) {
    await until(condition, label, 1000);
  }
  const saved = async (id: string) => (JSON.parse(await readFile(join(root, "state.json"), "utf8")) as PluginState)
    .jobs.find(job => job.id === id);
  const statusSent = (id: string) => lark.sent.find(sent => sent.uuid === statusCardUuid(id));
  const replySent = (id: string) => lark.sent.filter(sent => sent.uuid === id + ":0");
  const updates = () => lark.cardkitCalls.filter(call => call.op === "update");

  async function emit(id: string) {
    assert.equal(await lark.invoke(wireEvent({
      sender: { sender_id: { open_id: "owner" }, sender_type: "user" },
      message: {
        message_id: id, chat_id: "chat", chat_type: "group", message_type: "text",
        create_time: "1700000000000", content: JSON.stringify({ text: "please help" }),
      },
    })), undefined);
    await until(async () => paseo.received.has(id) && Boolean((await saved(id))?.card?.messageId), "job and status card");
  }
  function write(id: string, text: string) {
    paseo.append("agent", id, { type: "assistant_message", text });
  }
  async function showPreview(id: string, text: string) {
    write(id, text);
    await advanceUntil(() => lark.cardkitCalls.some(call => bodyElement(call)?.content.includes(text)), "preview body");
  }

  return {
    clock, paseo, lark, saved, statusSent, replySent, updates, emit, write, showPreview, until, advanceUntil, statusCardUuid,
    get runtime() { return runtime; },
    async restart() { await runtime.stop(); runtime = make(); await runtime.start(); },
  };
}

function bodyElement(call: CardkitCall): { content: string } | undefined {
  if (call.op !== "update") return undefined;
  const card = JSON.parse(call.body.card.data);
  return card.body.elements.find((element: { element_id?: string }) => element.element_id === "body");
}

test("G2c-01 a normal streamed reply collapses to a bodyless Replied card and posts the body once", async t => {
  const f = await setup(t, { streaming: true });
  const id = "m_normal";
  await f.emit(id);
  await f.showPreview(id, "Hello");
  const before = f.updates().length;

  f.write(id, "Done");
  f.paseo.finish = "idle";
  await f.advanceUntil(async () => (await f.saved(id))?.reply?.state === "sent", "reply sent");
  await f.advanceUntil(async () => {
    const saved = await f.saved(id);
    return saved?.card?.closed === true && saved.previewCollapsed === true;
  }, "collapsed card");

  const saved = (await f.saved(id))!;
  assert.equal(saved.previewCollapsed, true);
  assert.equal(f.replySent(id).length, 1, "the formal reply is posted once");
  const terminal = f.updates().slice(before);
  assert.ok(terminal.length >= 1);
  assert.equal(bodyElement(terminal.at(-1)!), undefined, "the last status-card update must not contain the preview");
  assert.ok(JSON.stringify(terminal.at(-1)?.body.card).includes("Replied"));
});

test("G2c-02 a rejected reply keeps the preview on the failed card", async t => {
  const f = await setup(t, { streaming: true });
  const id = "m_rejected";
  await f.emit(id);
  await f.showPreview(id, "partial answer");
  f.lark.send = req => req.data.uuid === id + ":0"
    ? { body: { code: 99991672 } }
    : { body: { code: 0, data: { message_id: "out_" + req.data.uuid } } };

  f.write(id, "Done");
  f.paseo.finish = "idle";
  await f.advanceUntil(async () => (await f.saved(id))?.reply?.state === "failed", "reply failed");
  await f.advanceUntil(async () => (await f.saved(id))?.card?.closed === true, "failed card");
  const last = f.updates().at(-1)!;
  assert.ok(bodyElement(last)?.content.includes("partial answer"), "failed reply must keep the preview");
  await f.advanceUntil(async () => (await f.saved(id))?.previewCollapsed !== true, "no collapse marker");
});

test("G2c-02 an uncertain reply keeps the preview while the reply is still pending", async t => {
  const f = await setup(t, { streaming: true });
  const id = "m_uncertain";
  await f.emit(id);
  await f.showPreview(id, "partial answer");
  f.lark.send = req => req.data.uuid === id + ":0"
    ? { body: { code: 0, data: {} } }
    : { body: { code: 0, data: { message_id: "out_" + req.data.uuid } } };

  f.write(id, "Done");
  f.paseo.finish = "idle";
  await f.advanceUntil(async () => {
    const reply = (await f.saved(id))?.reply;
    return reply?.state === "pending" && reply.code !== null;
  }, "reply uncertain");
  const saved = (await f.saved(id))!;
  assert.match(saved.reply?.code ?? "", /^UNKNOWN_[12]$/);
  assert.equal(saved.reply?.state, "pending");
  assert.equal(saved.previewCollapsed, undefined);
  assert.ok(bodyElement(f.updates().at(-1)!)?.content.includes("partial answer"));
});

test("G2c-04 without streaming the status card behavior is unchanged", async t => {
  const f = await setup(t, { streaming: "default" });
  const id = "m_plain";
  await f.emit(id);
  f.write(id, "Done");
  f.paseo.finish = "idle";
  await f.advanceUntil(() => f.replySent(id).length === 1, "formal reply");
  const saved = (await f.saved(id))!;
  assert.equal(saved.previewCollapsed, undefined);
  assert.equal(f.lark.cardkitCalls.length, 0);
  assert.ok(f.statusSent(id));
});

test("G2c-05 a confirmed reply with an uncollapsed card recovers with exactly one collapse patch", async t => {
  const start = Date.parse("2026-01-01T00:00:00.000Z");
  const f = await setup(t, { streaming: true, jobs: [seededJob(new Date(start).toISOString())] });
  await f.until(async () => f.updates().length === 1 && (await f.saved("m_resume"))?.previewCollapsed === true,
    "one collapse patch");
  const saved = (await f.saved("m_resume"))!;
  assert.equal(saved.previewCollapsed, true);
  assert.equal(f.replySent("m_resume").length, 0, "recovery must not resend the body");
  assert.equal(bodyElement(f.updates()[0]), undefined);

  f.clock.advance(10_000);
  await delay(30);
  assert.equal(f.updates().length, 1, "a collapsed card must not be patched again");
  await f.restart();
  f.clock.advance(10_000);
  await delay(30);
  assert.equal(f.updates().length, 1, "restart must not reopen a collapsed card");
});

test("V4 runtime resumes an uncertain collapse on a closed entity card", async t => {
  const seeded = seededJob("2026-01-01T00:00:00.000Z");
  seeded.previewCollapseState = "attempting";
  const f = await setup(t, { streaming: true, jobs: [seeded] });
  await f.advanceUntil(async () => (await f.saved("m_resume"))?.previewCollapsed === true, "replayed collapse");
  assert.equal(f.updates().length, 1);
  assert.equal(f.replySent("m_resume").length, 0);
});
