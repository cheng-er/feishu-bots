import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import axios, { type InternalAxiosRequestConfig } from "axios";
import { createFeishuDeps, FeishuChannel } from "../../../server/channel/feishu/feishu-channel.ts";
import { loadLark } from "../../../server/channel/feishu/runtime-loader.ts";
import { createGCardsController } from "../../../server/extensions/cards.ts";
import { createGCardSender } from "../../../server/extensions/send.ts";
import {
  appId, binding, buttonValue, harness, readySession, registrySnapshot, roadmapEvent, taskEvent, type Harness,
} from "./fixtures.ts";

const signal = new AbortController().signal;
const tokens = { code: 0, tenant_access_token: "fixture-token", expire: 7200 };
const group = { code: 0, data: { chat_mode: "group" } };
const sent = { code: 0, data: { message_id: "om_wire" } };
const credentials = { appId, appSecret: "fixture" };

function gate() {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  return { entered: entered.promise, release: release.resolve, async hold() {
    entered.resolve();
    await release.promise;
  } };
}

async function changeWhileWaiting<T>(pause: ReturnType<typeof gate>, pending: Promise<T>, change: () => void) {
  try {
    await Promise.race([pause.entered, pending.then(() => assert.fail("request did not reach the test gate"))]);
    change();
  } finally {
    pause.release();
  }
  return pending;
}

function delivery(event: ReturnType<typeof taskEvent>, check: () => string | null = () => null) {
  return {
    ...event, appId, producerId: "cards", type: "card-data", version: 1,
    receivedAt: "2026-01-01T00:00:00.000Z", destinationAlias: "cards",
    target: { kind: "binding" as const, bindingId: "coding" },
    binding: { ...binding, bindingId: "coding" }, session: { appId, generation: 1, check },
  };
}

function controller(h: Harness, source: ReturnType<typeof readySession>["source"], clock = () => "2026-01-01T00:01:00.000Z") {
  const session = { ...readySession(), source };
  const readSession = () => session;
  return createGCardsController({
    store: () => h.store, registry: () => registrySnapshot, readSession,
    sender: createGCardSender({ readSession, nowMs: () => Date.parse(clock()) }),
    clock: { now: clock }, nowMs: () => Date.parse(clock()),
    random: () => "0123456789abcdef0123456789abcdef",
    texts: () => ({ cardOpening: "opening", cardOutdated: "old", approvalForbidden: "forbidden",
      cardRateLimited: "rate", pinUncertain: "pin" }),
    log: code => h.logs.push(code),
  });
}

function response(url = "") {
  if (url.includes("/auth/")) return tokens;
  if (url.includes("/chats/")) return group;
  return sent;
}

async function wire(options: {
  intercept?(config: InternalAxiosRequestConfig): Promise<void>;
  dispatch?(config: InternalAxiosRequestConfig): Promise<void>;
  unmarked?: boolean;
} = {}) {
  const sdk = await loadLark();
  const requests: string[] = [];
  const purposes: string[] = [];
  const http = axios.create({ adapter: async config => {
    if (config.url?.includes("/messages") || config.url?.includes("/pins")) requests.push(config.method!);
    await options.dispatch?.(config);
    return { status: 200, statusText: "OK", headers: {}, config, data: response(config.url) };
  } });
  http.interceptors.request.use(async config => {
    await options.intercept?.(config);
    return config;
  });
  http.interceptors.response.use(r => (r.config as { $return_headers?: boolean }).$return_headers ? r : r.data);
  const deps = createFeishuDeps({ ...sdk, defaultHttpInstance: http });
  const channel = new FeishuChannel(credentials, { ...deps, createClient: (cred, abort, purpose) => {
    purposes.push(purpose ?? "default");
    const client = deps.createClient(cred, abort, purpose);
    return options.unmarked && purpose === "stopReceipt" ? { ...client } : client;
  } });
  return { channel, requests, purposes };
}

async function open(h: Harness, c = h.controller) {
  const match = c.matchCommand({ text: "roadmap", appId, binding });
  assert.ok(match);
  await c.openCommand(match, signal);
}

async function overview() {
  const h = harness();
  await h.controller.deliver(roadmapEvent(1), signal);
  await open(h);
  return h;
}

const row = (h: Harness) => h.store.state.gCardInstances![0];

async function actionResult(h: Harness) {
  for (let attempt = 0; attempt < 200; attempt++) {
    const state = h.store.state.gCardActions?.[0]?.state;
    if (state && state !== "started") return state;
    await sleep(5);
  }
  assert.fail("action did not settle");
}

test("G4-W01 T02 refuses a port with only unguarded sendCard", async () => {
  const h = harness();
  let posts = 0;
  const c = controller(h, {
    isCardGroup: async () => true,
    sendCard: async () => {
      posts++;
      return { kind: "sent", messageId: "om_unguarded" };
    },
  });
  const outcome = await c.consume(delivery(taskEvent("task-unmarked", 1)), signal);
  assert.deepEqual({ posts, outcome }, { posts: 0, outcome: "retry" });
  assert.ok(h.logs.length > 0, "fail closed records a diagnostic");
});

test("G4-W01 T02 refuses a concrete SDK transport without the G2 wire guard", async () => {
  const sdk = await loadLark();
  let posts = 0;
  const raw = {
    async post() { return tokens; },
    async request(config: { url: string }) {
      if (config.url.includes("/chats/")) return group;
      if (config.url.includes("/messages")) {
        posts++;
        return { data: sent, headers: {} };
      }
      throw new Error("unexpected fixture route");
    },
  };
  const deps = createFeishuDeps({ ...sdk, defaultHttpInstance: raw as never });
  const h = harness();
  const c = controller(h, new FeishuChannel(credentials, deps));
  const outcome = await c.consume(delivery(taskEvent("task-unmarked-sdk", 1)), signal);
  assert.deepEqual({ posts, outcome }, { posts: 0, outcome: "retry" });
});

test("G4-W01 T09 refuses F7 even when its adapter guard is available", async () => {
  const w = await wire({ unmarked: true });
  const c = controller(harness(), w.channel);
  const outcome = await c.consume(delivery(taskEvent("task-f7", 1)), signal);
  assert.deepEqual({ writes: w.requests, fallback: w.purposes.includes("f7Card"), outcome },
    { writes: [], fallback: false, outcome: "retry" });
});

test("G4-W01 T01 uses the G2 adapter guard on details and G6 creates", async () => {
  for (const kind of ["detail", "event"] as const) {
    const h = kind === "detail" ? await overview() : harness();
    const pause = gate();
    const w = await wire({ intercept: async config => {
      if (config.method === "post" && config.url?.includes("/messages")) await pause.hold();
    } });
    let now = "2026-01-01T00:01:00.000Z";
    const c = controller(h, w.channel, () => now);
    const revoke = () => { now = "2026-01-02T00:00:00.000Z"; };
    if (kind === "detail") {
      const ack = await c.action({
        operatorOpenId: binding.ownerOpenId, chatId: binding.chatId, messageId: row(h).messageId!,
        value: buttonValue(h.sender.sends[0].card), deliveryId: "w01-detail",
      }, appId);
      assert.equal(ack?.toast.type, "info");
      await pause.entered;
      revoke();
      pause.release();
      assert.equal(await actionResult(h), "rejected");
      await c.stop();
    } else {
      const pending = c.consume(delivery(taskEvent("task-late-post", 1)), signal);
      assert.equal(await changeWhileWaiting(pause, pending, revoke), "retry");
    }
    assert.deepEqual(w.requests, []);
    assert.ok(w.purposes.includes("stopReceipt"));
    assert.ok(!w.purposes.includes("f7Card"));
  }
  const w = await wire();
  const c = controller(harness(), w.channel);
  assert.equal(await c.consume(delivery(taskEvent("task-allowed", 1)), signal), "settled");
  assert.deepEqual(w.requests, ["post"]);
});

test("G4-W02 T04 refreshes old Pin ownership after the new ownership is durable", async () => {
  const h = await overview();
  const old = row(h).messageId!;
  const changed = roadmapEvent(2);
  changed.payload.views[0].sections[0].items[0] = "new pin version";
  h.sender.patchOutcomes.push({ kind: "rejected", code: "FEISHU_1" });
  await h.controller.deliver(changed, signal);
  const pause = gate();
  const update = h.store.update.bind(h.store);
  h.store.update = async mutator => {
    if (mutator.toString().includes("operatorId: item.operatorId")) await pause.hold();
    return update(mutator);
  };
  await changeWhileWaiting(pause, open(h), () => {
    h.sender.pinItems = [{
      messageId: old, operatorId: "ou_other", operatorIdType: "open_id", createTime: "1767225630000", own: false,
    }];
  });
  assert.deepEqual(h.sender.unpinCalls, [], "a recreated Pin now belongs to someone else");
  assert.ok(h.sender.pinned.has(old));
  assert.equal(h.store.state.gCardPins?.find(pin => pin.messageId === row(h).messageId)?.state, "confirmed");
});

test("G4-W03 T03 blocks late PATCH revocation and still settles a dispatched PATCH", async () => {
  const results = [];
  for (const dispatched of [false, true]) {
    const h = harness();
    await h.controller.deliver(taskEvent("task-existing", 1), signal);
    const pause = gate();
    const holdPatch = async (config: InternalAxiosRequestConfig) => {
      if (config.method === "patch") await pause.hold();
    };
    const w = await wire(dispatched ? { dispatch: holdPatch } : { intercept: holdPatch });
    let allowed = true;
    const c = controller(h, w.channel);
    const pending = c.consume(delivery(taskEvent("task-existing", 2), () => allowed ? null : "G_NOT_AUTHORIZED"), signal);
    const outcome = await changeWhileWaiting(pause, pending, () => { allowed = false; });
    results.push({ outcome, requests: w.requests, version: row(h).contentVersion });
  }
  assert.deepEqual(results, [
    { outcome: "retry", requests: [], version: 1 },
    { outcome: "settled", requests: ["patch"], version: 2 },
  ]);
});

test("G4-W03 Pin creation and deletion share the G2 write boundary", async () => {
  const results = [];
  for (const operation of ["pin", "unpin"] as const) {
    const pause = gate();
    const w = await wire({ intercept: async config => {
      if (config.url?.includes("/pins") && config.method !== "get") await pause.hold();
    }, dispatch: async config => {
      if (config.method === "delete") assert.equal(config.data, undefined);
    } });
    const sender = createGCardSender({ nowMs: () => 0, readSession: () => ({ ...readySession(), source: w.channel }) });
    const session = sender.session({ appId, binding });
    assert.equal(session.kind, "ok");
    let allowed = true;
    const pending = session.ops[operation]("om_owned", () => allowed ? null : "G_NOT_AUTHORIZED");
    const outcome = await changeWhileWaiting(pause, pending, () => { allowed = false; });
    results.push({ outcome: outcome.kind, writes: [...w.requests] });
    const retry = await session.ops[operation]("om_owned", () => null);
    results.push({ outcome: retry.kind, writes: [...w.requests] });
  }
  assert.deepEqual(results, [
    { outcome: "rejected", writes: [] }, { outcome: "ok", writes: ["post"] },
    { outcome: "rejected", writes: [] }, { outcome: "ok", writes: ["delete"] },
  ]);
});

test("G4-W04 T05 clears a known-unsent intent and retries after authorization returns", async () => {
  const h = harness();
  let allowed = true;
  let now = "2026-01-01T00:01:00.000Z";
  const pause = gate();
  const w = await wire({ intercept: async config => {
    if (config.method === "post" && config.url?.includes("/messages")) await pause.hold();
  } });
  const c = controller(h, w.channel, () => now);
  const event = delivery(taskEvent("task-retry", 1), () => allowed ? null : "G_NOT_AUTHORIZED");
  const before = await changeWhileWaiting(pause, c.consume(event, signal), () => { allowed = false; });
  const pending = h.store.state.gCardSends!.length;
  allowed = true;
  now = "2026-01-01T00:02:01.000Z";
  const after = await c.consume(event, signal);
  assert.deepEqual({ before, pending, after, writes: w.requests, intents: h.store.state.gCardSends!.length },
    { before: "retry", pending: 0, after: "settled", writes: ["post"], intents: 0 });
});

test("G4-W04 a command only reconciles an unknown POST", async () => {
  const h = harness();
  await h.controller.deliver(roadmapEvent(1), signal);
  h.sender.sendOutcomes.push({ kind: "unknown" });
  await open(h);
  const pending = h.store.get().gCardSends;
  await open(h, h.restart());
  assert.equal(h.sender.sends.length, 1, "a potentially delivered POST must not be repeated");
  assert.deepEqual(h.store.get().gCardSends, pending);
});

test("G4-W05 T06 a full intent table preserves unknown sends across replay", async () => {
  const h = harness();
  h.sender.sendOutcomes.push({ kind: "unknown" });
  const event = taskEvent("task-old-unknown", 1);
  assert.equal(await h.controller.consume(delivery(event), signal), "uncertain");
  const old = h.store.state.gCardSends![0];
  h.store.state.gCardSends = [old, ...Array.from({ length: 199 }, (_, i) => ({
    ...old, instanceKey: "seed-" + i, uuid: "g4:" + (i + 1).toString(16).padStart(40, "0"),
  }))];
  const full = h.store.get().gCardSends;
  const overflow = await h.controller.consume(delivery(taskEvent("task-next", 1)), signal);
  const replay = await h.restart().consume(delivery({ ...event, eventId: "later-copy" }), signal);
  assert.deepEqual({ overflow, replay, posts: h.sender.sends.length },
    { overflow: "retry", replay: "uncertain", posts: 1 });
  assert.deepEqual(h.store.state.gCardSends, full);
  h.store.state.gCardSends!.pop();
  assert.equal(await h.controller.consume(delivery(taskEvent("task-next", 1)), signal), "settled");
  assert.equal(h.sender.sends.length, 2);
  assert.deepEqual(h.store.state.gCardSends, full!.slice(0, -1));
});

test("G4 T08 keeps G7 binding metadata out of strict G4 records", async () => {
  const h = harness();
  h.store.state.bindings[0].groupStatusAuthorization = { appId, generation: 3 };
  h.setSession(readySession(h.store.get().bindings));
  await h.controller.deliver(roadmapEvent(1), signal);
  await open(h);
  await h.controller.action({
    operatorOpenId: binding.ownerOpenId, chatId: binding.chatId, messageId: row(h).messageId!,
    value: buttonValue(h.sender.sends[0].card), deliveryId: "t08-detail",
  }, appId);
  assert.equal(await actionResult(h), "sent");
  h.sender.sendOutcomes.push({ kind: "unknown" });
  assert.equal(await h.controller.consume(delivery(taskEvent("task-unknown", 1)), signal), "uncertain");
  const state = h.store.get();
  assert.equal(state.bindings[0].groupStatusAuthorization?.generation, 3);
  for (const records of [state.gCardData, state.gCardVersions, state.gCardInstances, state.gCardPins,
    state.gCardActions, state.gCardSends]) {
    assert.ok(records?.length);
    assert.ok(records.every(record => !("groupStatusAuthorization" in record)));
  }
});
