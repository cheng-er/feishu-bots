import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import http from "node:http";
import test from "node:test";
import type { TestContext } from "node:test";
import { createFeishuDeps, FeishuChannel } from "../../server/channel/feishu/feishu-channel.ts";
import { loadLark } from "../../server/channel/feishu/runtime-loader.ts";
import type { F7ChannelPort, RenderExtensionCard, SendResult } from "../../server/core/types.ts";
import * as f7Send from "../../server/f7/send.ts";
import type { F7SendControllerDeps, F7SessionSnapshot } from "../../server/f7/send.ts";
import {
  F7_CARD_MAX_BYTES,
  F7SendOutputSchema,
  type CardTemplateRegistryV1,
  type CardTemplateV1,
  type F7SendInput,
} from "../../shared/f7-cards.ts";
import type { Binding } from "../../shared/state.ts";
import { FakeLarkHttp } from "../fakes/fake-lark-http.ts";

const APP_1 = "cli_0000000000000001";
const APP_2 = "cli_0000000000000002";
const AGENT_1 = "agent-news";
const AGENT_2 = "agent-roadmap";
const CHAT_1 = "oc_group_1";
const CHAT_2 = "oc_group_2";
const BOUND_AT_1 = "2026-11-24T00:00:00.000Z";
const BOUND_AT_2 = "2026-11-24T01:00:00.000Z";

class MonotonicClock {
  #now: number;
  constructor(initial = 1_000_000) {
    this.#now = initial;
  }
  nowMs = () => this.#now;
  advance(ms: number) {
    this.#now += ms;
  }
  set(next: number) {
    this.#now = next;
  }
}

function reqId(n: number): string {
  return `12345678-9abc-4def-8abc-${String(n).padStart(12, "0")}`;
}

function makeTemplate(overrides: Partial<CardTemplateV1> = {}): CardTemplateV1 {
  return {
    id: "news.daily",
    appId: APP_1,
    binding: { agentId: AGENT_1, chatId: CHAT_1, boundAt: BOUND_AT_1 },
    title: "Daily Brief",
    sections: [
      { key: "headlines", label: "Headlines", maxItems: 2 },
      { key: "follow-up", label: "Follow Up", maxItems: 2 },
    ],
    ...overrides,
  };
}

function makeBinding(overrides: Partial<Binding> = {}): Binding {
  return {
    agentId: AGENT_1,
    chatId: CHAT_1,
    boundAt: BOUND_AT_1,
    ownerOpenId: "ou_owner_1",
    ...overrides,
  };
}

function makeInput(overrides: Partial<F7SendInput> = {}): F7SendInput {
  return {
    cardId: "news.daily",
    requestId: reqId(1),
    sections: [
      { key: "headlines", items: ["Item A", "Item B"] },
      { key: "follow-up", items: ["Check C"] },
    ],
    ...overrides,
  };
}

function stubRender(template: CardTemplateV1, input: F7SendInput): ReturnType<RenderExtensionCard> {
  return {
    ok: true,
    card: {
      schema: "2.0",
      header: { title: { tag: "plain_text", content: template.title } },
      body: {
        elements: template.sections.flatMap(sec => {
          const supplied = input.sections.find(s => s.key === sec.key)!;
          return [
            { tag: "plain_text", content: sec.label },
            ...supplied.items.map(item => ({ tag: "plain_text", content: item })),
          ];
        }),
      },
    },
  };
}

function makeFakePort() {
  const groupCalls: string[] = [];
  const sendCalls: Array<{ chatId: string; card: object; uuid: string }> = [];
  let nextGroup: (chatId: string) => Promise<boolean> | boolean = () => true;
  let nextSend: (chatId: string, card: object, uuid: string) => Promise<SendResult> | SendResult =
    () => ({ kind: "sent", messageId: `om_${sendCalls.length}` });
  const port: F7ChannelPort = {
    async isCardGroup(chatId) {
      groupCalls.push(chatId);
      return nextGroup(chatId);
    },
    async sendCard(chatId, card, uuid) {
      sendCalls.push({ chatId, card, uuid });
      return nextSend(chatId, card, uuid);
    },
  };
  return {
    port,
    groupCalls,
    sendCalls,
    setGroup(fn: typeof nextGroup) { nextGroup = fn; },
    setSend(fn: typeof nextSend) { nextSend = fn; },
  };
}

function createHarness(opts?: {
  clock?: MonotonicClock;
  registry?: CardTemplateRegistryV1;
  session?: F7SessionSnapshot;
  renderCard?: RenderExtensionCard;
  nowMs?: () => number;
}) {
  const clock = opts?.clock ?? new MonotonicClock();
  const fakePort = makeFakePort();
  let registry: CardTemplateRegistryV1 = opts?.registry ?? { version: 1, cards: [makeTemplate()] };
  let session: F7SessionSnapshot = opts?.session ?? {
    kind: "ready",
    appId: APP_1,
    generation: 1,
    source: fakePort.port,
    bindings: [makeBinding()],
  };
  const controller = f7Send.createF7SendController({
    nowMs: opts?.nowMs ?? clock.nowMs,
    getRegistry: () => registry,
    readSession: () => session,
    renderCard: opts?.renderCard ?? stubRender,
  });
  return {
    clock,
    fakePort,
    controller,
    setRegistry(next: CardTemplateRegistryV1) { registry = next; },
    getSession() { return session; },
    setSession(next: F7SessionSnapshot) { session = next; },
  };
}

async function createWireHarness(t: TestContext, opts?: { clock?: MonotonicClock; wallNow?: () => number }) {
  const lark = new FakeLarkHttp();
  const clock = opts?.clock ?? new MonotonicClock();
  const wallNow = opts?.wallNow ?? clock.nowMs;
  const baseDeps = await lark.install(t);
  const channel = new FeishuChannel(
    { appId: APP_1, appSecret: "s3cr3t" },
    { ...baseDeps, now: wallNow },
  );
  const registry: CardTemplateRegistryV1 = { version: 1, cards: [makeTemplate()] };
  let session: F7SessionSnapshot = {
    kind: "ready",
    appId: APP_1,
    generation: 1,
    source: channel,
    bindings: [makeBinding()],
  };
  const controller = f7Send.createF7SendController({
    nowMs: clock.nowMs,
    getRegistry: () => registry,
    readSession: () => session,
    renderCard: stubRender,
  });
  return {
    lark,
    clock,
    channel,
    controller,
    session,
    setSession(next: F7SessionSnapshot) { session = next; },
  };
}

async function createLocalhostChannel(
  t: TestContext,
  handler: (req: http.IncomingMessage, res: http.ServerResponse) => void,
) {
  const prevLower = process.env.no_proxy;
  const prevUpper = process.env.NO_PROXY;
  process.env.no_proxy = "127.0.0.1";
  process.env.NO_PROXY = "127.0.0.1";
  t.after(() => {
    if (prevLower === undefined) delete process.env.no_proxy;
    else process.env.no_proxy = prevLower;
    if (prevUpper === undefined) delete process.env.NO_PROXY;
    else process.env.NO_PROXY = prevUpper;
  });

  const server = http.createServer((req, res) => {
    req.resume();
    res.setHeader("Content-Type", "application/json");
    const reqPath = (req.url ?? "/").split("?")[0];
    if (reqPath === "/open-apis/auth/v3/tenant_access_token/internal") {
      res.end(JSON.stringify({ code: 0, tenant_access_token: "fake-token", expire: 7200 }));
      return;
    }
    if (reqPath.startsWith("/open-apis/im/v1/chats/")) {
      res.end(JSON.stringify({ code: 0, data: { chat_mode: "group", name: "Ops" } }));
      return;
    }
    handler(req, res);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  });

  const address = server.address();
  assert.ok(address && typeof address === "object");
  const origin = `http://127.0.0.1:${address.port}`;
  const sdk = await loadLark();
  const FEISHU_ORIGIN = "https://open.feishu.cn";
  const intercept = sdk.defaultHttpInstance.interceptors.request.use(
    config => {
      assert.ok(config.url?.startsWith(FEISHU_ORIGIN + "/"), `unexpected url: ${config.url}`);
      config.url = origin + config.url.slice(FEISHU_ORIGIN.length);
      config.proxy = false;
      return config;
    },
    undefined,
    { synchronous: true },
  );
  t.after(() => sdk.defaultHttpInstance.interceptors.request.eject(intercept));

  const clock = new MonotonicClock();
  const channel = new FeishuChannel(
    { appId: APP_1, appSecret: "s3cr3t" },
    { ...createFeishuDeps(sdk, 1000), now: clock.nowMs },
  );
  t.after(() => channel.stop());
  return { channel, clock };
}

test("F7b-01d sender rejects non-group, missing chat_mode, non-zero, string zero, missing code, disconnect, and timeout via real FeishuChannel with zero POSTs", async t => {
  const { lark, clock, controller } = await createWireHarness(t);
  const failures: Array<() => unknown> = [
    () => ({ body: { code: 0, data: { chat_mode: "p2p" } } }),
    () => ({ body: { code: 0, data: { name: "No Mode" } } }),
    () => ({ status: 200, body: { code: 230001, data: { chat_mode: "group" } } }),
    () => ({ status: 200, body: { data: { chat_mode: "group" } } }),
    () => ({ status: 200, body: { code: "0", data: { chat_mode: "group" } } }),
    () => ({ status: 400, body: { code: 99991672, msg: "no scope" } }),
    () => { throw Object.assign(new Error("reset"), { code: "ECONNRESET" }); },
    () => { throw Object.assign(new Error("timeout"), { code: "ETIMEDOUT" }); },
  ];
  for (const [index, reply] of failures.entries()) {
    lark.chat = () => reply() as ReturnType<FakeLarkHttp["chat"]>;
    const res = await controller.send({ agentId: AGENT_1, input: makeInput({ requestId: reqId(10 + index) }) });
    assert.deepEqual(res, { ok: false, code: "F7_GROUP_UNVERIFIED", retryAfterMs: null });
    assert.equal(lark.sent.length, 0);
    clock.advance(f7Send.F7_CHAT_INTERVAL_MS);
  }

  lark.chat = () => ({ body: { code: 0, data: { chat_mode: "group", name: "Group 1" } } });
  const ok = await controller.send({ agentId: AGENT_1, input: makeInput({ requestId: reqId(99) }) });
  assert.deepEqual(ok, { ok: true });
  assert.equal(lark.sent.length, 1);
});

test("F7b-02a unauthorized agent, wrong app, missing or rebuilt binding make zero external requests", async () => {
  const cases: Array<{ name: string; setup: () => ReturnType<typeof createHarness>; agentId?: string; input?: F7SendInput }> = [
    {
      name: "empty registry",
      setup: () => createHarness({ registry: { version: 1, cards: [] } }),
    },
    {
      name: "unknown cardId",
      setup: () => createHarness(),
      input: makeInput({ cardId: "other.card" }),
    },
    {
      name: "different agentId",
      setup: () => createHarness(),
      agentId: AGENT_2,
    },
    {
      name: "wrong appId",
      setup: () => createHarness({ registry: { version: 1, cards: [makeTemplate({ appId: APP_2 })] } }),
    },
    {
      name: "missing binding",
      setup: () => createHarness({
        session: { kind: "ready", appId: APP_1, generation: 1, source: makeFakePort().port, bindings: [] },
      }),
    },
    {
      name: "different chatId in binding",
      setup: () => createHarness({
        session: {
          kind: "ready",
          appId: APP_1,
          generation: 1,
          source: makeFakePort().port,
          bindings: [makeBinding({ chatId: CHAT_2 })],
        },
      }),
    },
    {
      name: "rebuilt binding with newer boundAt",
      setup: () => createHarness({
        session: {
          kind: "ready",
          appId: APP_1,
          generation: 1,
          source: makeFakePort().port,
          bindings: [makeBinding({ boundAt: BOUND_AT_2 })],
        },
      }),
    },
  ];

  for (const entry of cases) {
    const h = entry.setup();
    const res = await h.controller.send({ agentId: entry.agentId ?? AGENT_1, input: entry.input ?? makeInput() });
    assert.deepEqual(res, { ok: false, code: "F7_CARD_UNAVAILABLE", retryAfterMs: null }, entry.name);
    assert.equal(h.fakePort.groupCalls.length, 0, entry.name);
    assert.equal(h.fakePort.sendCalls.length, 0, entry.name);
  }

  // Rejection consumes zero quota: a valid call at the exact same timestamp succeeds.
  const shared = createHarness({
    registry: { version: 1, cards: [makeTemplate({ id: "news.daily" }), makeTemplate({ id: "news.other", appId: APP_2 })] },
  });
  assert.deepEqual(
    await shared.controller.send({ agentId: AGENT_1, input: makeInput({ cardId: "news.other", requestId: reqId(1) }) }),
    { ok: false, code: "F7_CARD_UNAVAILABLE", retryAfterMs: null },
  );
  assert.deepEqual(
    await shared.controller.send({ agentId: AGENT_1, input: makeInput({ cardId: "news.daily", requestId: reqId(2) }) }),
    { ok: true },
  );
});

test("F7b-02b session readiness states and server-side binding routing", async () => {
  const hNotConf = createHarness({ session: { kind: "not_configured" } });
  assert.deepEqual(
    await hNotConf.controller.send({ agentId: AGENT_1, input: makeInput() }),
    { ok: false, code: "NOT_CONFIGURED", retryAfterMs: null },
  );
  assert.deepEqual(
    await hNotConf.controller.send({ agentId: AGENT_2, input: makeInput() }),
    { ok: false, code: "F7_CARD_UNAVAILABLE", retryAfterMs: null },
  );

  const hUnavail = createHarness({ session: { kind: "unavailable" } });
  assert.deepEqual(
    await hUnavail.controller.send({ agentId: AGENT_1, input: makeInput() }),
    { ok: false, code: "FEISHU_UNAVAILABLE", retryAfterMs: null },
  );

  const hStopped = createHarness({ session: { kind: "stopped" } });
  assert.deepEqual(
    await hStopped.controller.send({ agentId: AGENT_1, input: makeInput() }),
    { ok: false, code: "STOPPED", retryAfterMs: null },
  );

  const hReady = createHarness();
  const preAborted = new AbortController();
  preAborted.abort();
  assert.deepEqual(
    await hReady.controller.send({ agentId: AGENT_1, input: makeInput(), signal: preAborted.signal }),
    { ok: false, code: "STOPPED", retryAfterMs: null },
  );
  assert.equal(hReady.fakePort.groupCalls.length, 0);

  hReady.controller.stop();
  assert.deepEqual(
    await hReady.controller.send({ agentId: AGENT_1, input: makeInput() }),
    { ok: false, code: "STOPPED", retryAfterMs: null },
  );
  assert.equal(hReady.fakePort.groupCalls.length, 0);

  // Server-side binding selects the target chatId for multiple templates under the same agent.
  const hMulti = createHarness({
    registry: {
      version: 1,
      cards: [
        makeTemplate({ id: "news.daily", binding: { agentId: AGENT_1, chatId: CHAT_1, boundAt: BOUND_AT_1 } }),
        makeTemplate({ id: "coding.roadmap", binding: { agentId: AGENT_1, chatId: CHAT_2, boundAt: BOUND_AT_1 } }),
      ],
    },
    session: {
      kind: "ready",
      appId: APP_1,
      generation: 1,
      source: makeFakePort().port,
      bindings: [makeBinding({ chatId: CHAT_2 })],
    },
  });
  const multiGroupCalls: string[] = [];
  const multiSendCalls: string[] = [];
  hMulti.setSession({
    kind: "ready",
    appId: APP_1,
    generation: 1,
    source: {
      async isCardGroup(chatId) { multiGroupCalls.push(chatId); return true; },
      async sendCard(chatId) { multiSendCalls.push(chatId); return { kind: "sent", messageId: "om_2" }; },
    },
    bindings: [makeBinding({ chatId: CHAT_2 })],
  });
  assert.deepEqual(
    await hMulti.controller.send({ agentId: AGENT_1, input: makeInput({ cardId: "coding.roadmap" }) }),
    { ok: true },
  );
  assert.deepEqual(multiGroupCalls, [CHAT_2]);
  assert.deepEqual(multiSendCalls, [CHAT_2]);
});

test("F7b-03a mutations during in-flight group check prevent POST and map exact failure codes", async () => {
  const mutations: Array<{ name: string; expected: string; mutate: (h: ReturnType<typeof createHarness>, binding: Binding, ac: AbortController) => void }> = [
    {
      name: "rebind boundAt changed",
      expected: "F7_CARD_UNAVAILABLE",
      mutate: h => h.setSession({
        kind: "ready", appId: APP_1, generation: 1, source: h.fakePort.port, bindings: [makeBinding({ boundAt: BOUND_AT_2 })],
      }),
    },
    {
      name: "ownerOpenId mutated in place on snapshot binding object",
      expected: "F7_CARD_UNAVAILABLE",
      mutate: (_h, binding) => { binding.ownerOpenId = "ou_other_owner"; },
    },
    {
      name: "bot removed / binding deleted",
      expected: "F7_CARD_UNAVAILABLE",
      mutate: h => h.setSession({
        kind: "ready", appId: APP_1, generation: 1, source: h.fakePort.port, bindings: [],
      }),
    },
    {
      name: "appId switched",
      expected: "F7_CARD_UNAVAILABLE",
      mutate: h => h.setSession({
        kind: "ready", appId: APP_2, generation: 2, source: h.fakePort.port, bindings: [makeBinding()],
      }),
    },
    {
      name: "session stopped",
      expected: "STOPPED",
      mutate: h => h.setSession({ kind: "stopped" }),
    },
    {
      name: "controller stop called",
      expected: "STOPPED",
      mutate: h => h.controller.stop(),
    },
    {
      name: "session unavailable",
      expected: "FEISHU_UNAVAILABLE",
      mutate: h => h.setSession({ kind: "unavailable" }),
    },
    {
      name: "same app restarted (generation incremented)",
      expected: "STOPPED",
      mutate: h => h.setSession({
        kind: "ready", appId: APP_1, generation: 2, source: h.fakePort.port, bindings: [makeBinding()],
      }),
    },
    {
      name: "same app new source channel object",
      expected: "STOPPED",
      mutate: h => h.setSession({
        kind: "ready", appId: APP_1, generation: 1, source: makeFakePort().port, bindings: [makeBinding()],
      }),
    },
    {
      name: "caller cancelled",
      expected: "STOPPED",
      mutate: (_h, _b, ac) => ac.abort(),
    },
    {
      name: "card removed from registry",
      expected: "F7_CARD_UNAVAILABLE",
      mutate: h => h.setRegistry({ version: 1, cards: [] }),
    },
  ];

  for (const item of mutations) {
    const binding = makeBinding();
    const h = createHarness();
    h.setSession({
      kind: "ready",
      appId: APP_1,
      generation: 1,
      source: h.fakePort.port,
      bindings: [binding],
    });
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<boolean>();
    h.fakePort.setGroup(async () => {
      entered.resolve();
      return release.promise;
    });

    const ac = new AbortController();
    const pending = h.controller.send({ agentId: AGENT_1, input: makeInput(), signal: ac.signal });
    await entered.promise;
    item.mutate(h, binding, ac);
    release.resolve(true);

    const res = await pending;
    assert.deepEqual(res, { ok: false, code: item.expected, retryAfterMs: null }, item.name);
    assert.equal(h.fakePort.sendCalls.length, 0, item.name);
  }
});

test("F7b-03b zero await between final session/binding check and POST call", async () => {
  let microtaskRan = false;
  let observedInSend = true;
  let readCalls = 0;
  const fakePort = makeFakePort();
  fakePort.setSend(() => {
    observedInSend = microtaskRan;
    return { kind: "sent", messageId: "om_sync" };
  });

  const clock = new MonotonicClock();
  const controller = f7Send.createF7SendController({
    nowMs: clock.nowMs,
    getRegistry: () => ({ version: 1, cards: [makeTemplate()] }),
    readSession: () => {
      readCalls++;
      if (readCalls === 2) {
        queueMicrotask(() => { microtaskRan = true; });
      }
      return {
        kind: "ready",
        appId: APP_1,
        generation: 1,
        source: fakePort.port,
        bindings: [makeBinding()],
      };
    },
    renderCard: stubRender,
  });

  const res = await controller.send({ agentId: AGENT_1, input: makeInput() });
  assert.deepEqual(res, { ok: true });
  assert.equal(readCalls >= 2, true);
  assert.equal(observedInSend, false);

  // A microtask queued right before isCardGroup resolves runs before the final sync check and aborts POST.
  const h = createHarness();
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<boolean>();
  h.fakePort.setGroup(async () => {
    entered.resolve();
    return release.promise;
  });
  const pending = h.controller.send({ agentId: AGENT_1, input: makeInput() });
  await entered.promise;
  queueMicrotask(() => {
    h.setSession({ kind: "ready", appId: APP_1, generation: 1, source: h.fakePort.port, bindings: [] });
  });
  release.resolve(true);
  assert.deepEqual(await pending, { ok: false, code: "F7_CARD_UNAVAILABLE", retryAfterMs: null });
  assert.equal(h.fakePort.sendCalls.length, 0);
});

test("F7b-03c post-POST app switch, stop, cancel, generation change, or unknown result settle as SEND_UNCERTAIN", async () => {
  const cases: Array<{
    name: string;
    mutateWhileSending?: (h: ReturnType<typeof createHarness>, ac: AbortController) => void;
    sendResult: () => SendResult;
  }> = [
    {
      name: "app switched during POST",
      mutateWhileSending: h => h.setSession({
        kind: "ready", appId: APP_2, generation: 2, source: h.fakePort.port, bindings: [makeBinding()],
      }),
      sendResult: () => ({ kind: "sent", messageId: "om_late" }),
    },
    {
      name: "session stopped during POST",
      mutateWhileSending: h => h.setSession({ kind: "stopped" }),
      sendResult: () => ({ kind: "sent", messageId: "om_late" }),
    },
    {
      name: "controller stopped during POST",
      mutateWhileSending: h => h.controller.stop(),
      sendResult: () => ({ kind: "sent", messageId: "om_late" }),
    },
    {
      name: "caller aborted during POST",
      mutateWhileSending: (_h, ac) => ac.abort(),
      sendResult: () => ({ kind: "sent", messageId: "om_late" }),
    },
    {
      name: "channel returned unknown",
      sendResult: () => ({ kind: "unknown" }),
    },
    {
      name: "channel threw error",
      sendResult: () => { throw new Error("socket crashed"); },
    },
    {
      name: "channel returned sent with empty messageId",
      sendResult: () => ({ kind: "sent", messageId: "" }),
    },
  ];

  for (const item of cases) {
    const h = createHarness();
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<SendResult>();
    h.fakePort.setSend(async () => {
      entered.resolve();
      return release.promise;
    });

    const ac = new AbortController();
    const pending = h.controller.send({ agentId: AGENT_1, input: makeInput(), signal: ac.signal });
    await entered.promise;
    item.mutateWhileSending?.(h, ac);
    try {
      release.resolve(item.sendResult());
    } catch (err) {
      release.reject(err);
    }

    assert.deepEqual(await pending, { ok: false, code: "SEND_UNCERTAIN", retryAfterMs: null }, item.name);

    // If session is still active with same app/binding, replaying the same request returns cached SEND_UNCERTAIN without POST.
    if (item.name === "channel returned unknown" || item.name === "channel threw error" || item.name === "channel returned sent with empty messageId") {
      const replay = await h.controller.send({ agentId: AGENT_1, input: makeInput() });
      assert.deepEqual(replay, { ok: false, code: "SEND_UNCERTAIN", retryAfterMs: null }, item.name);
      assert.equal(h.fakePort.sendCalls.length, 1, item.name);
    }
  }
});

test("F7b-03g pin generation, appId, and source values against in-place session mutation during group check and POST", async t => {
  for (const when of ["group", "post"] as const) {
    for (const key of ["generation", "appId", "source"] as const) {
      await t.test(`${when} ${key} in-place`, async () => {
        const clock = new MonotonicClock();
        let postCount = 0;
        const groupGate = Promise.withResolvers<boolean>();
        const postGate = Promise.withResolvers<SendResult>();
        const enteredPost = Promise.withResolvers<void>();
        const origSource: F7ChannelPort = {
          isCardGroup: () => groupGate.promise,
          sendCard: () => {
            postCount++;
            enteredPost.resolve();
            return postGate.promise;
          },
        };
        const session = {
          kind: "ready" as const,
          appId: APP_1,
          generation: 1,
          source: origSource,
          bindings: [makeBinding()],
        };
        const controller = f7Send.createF7SendController({
          nowMs: clock.nowMs,
          getRegistry: () => ({ version: 1, cards: [makeTemplate()] }),
          readSession: () => session,
          renderCard: stubRender,
        });

        const pending = controller.send({ agentId: AGENT_1, input: makeInput() });
        if (when === "post") {
          groupGate.resolve(true);
          await enteredPost.promise;
        } else {
          await Promise.resolve();
        }

        if (key === "generation") session.generation = 2;
        else if (key === "appId") session.appId = APP_2;
        else {
          session.source = {
            isCardGroup: () => { throw new Error("unexpected new channel query"); },
            sendCard: () => { postCount++; return Promise.resolve({ kind: "sent", messageId: "om_wrong_source" }); },
          };
        }

        groupGate.resolve(true);
        postGate.resolve({ kind: "sent", messageId: "om_1" });
        const result = await pending;

        if (when === "group") {
          assert.deepEqual(
            result,
            { ok: false, code: key === "appId" ? "F7_CARD_UNAVAILABLE" : "STOPPED", retryAfterMs: null },
          );
          assert.equal(postCount, 0);
          assert.equal(controller.counts().settled, 0);
        } else {
          assert.deepEqual(result, { ok: false, code: "SEND_UNCERTAIN", retryAfterMs: null });
          assert.equal(postCount, 1);
          // Restore pinned session fields and verify SEND_UNCERTAIN was settled in cache without re-POSTing.
          session.generation = 1;
          session.appId = APP_1;
          session.source = origSource;
          assert.deepEqual(
            await controller.send({ agentId: AGENT_1, input: makeInput() }),
            { ok: false, code: "SEND_UNCERTAIN", retryAfterMs: null },
          );
          assert.equal(postCount, 1);
        }
      });
    }
  }
});

test("F7b-03d abort during real SDK token fetch before message POST returns STOPPED with zero POSTs and leaves requestId unsettled", async t => {
  const { lark, clock, controller } = await createWireHarness(t);
  lark.chat = () => ({ body: { code: 0, data: { chat_mode: "group" } } });

  const tokenEntered = Promise.withResolvers<void>();
  const tokenRelease = Promise.withResolvers<void>();
  let tokenCalls = 0;
  lark.token = async () => {
    const token = { body: { code: 0, tenant_access_token: "fake-token", expire: 7200 } };
    if (++tokenCalls === 2) {
      tokenEntered.resolve();
      await tokenRelease.promise;
    }
    return token;
  };

  const ac = new AbortController();
  const pending = controller.send({ agentId: AGENT_1, input: makeInput({ requestId: reqId(1) }), signal: ac.signal });
  await tokenEntered.promise;
  assert.equal(lark.requests.filter(r => r.path.includes("/im/v1/messages")).length, 0);

  ac.abort();
  tokenRelease.resolve();
  const result = await pending;
  assert.deepEqual(result, { ok: false, code: "STOPPED", retryAfterMs: null });
  assert.equal(lark.requests.filter(r => r.path.includes("/im/v1/messages")).length, 0);
  assert.equal(controller.counts().settled, 0);
  assert.equal(controller.counts().inFlight, false);

  // Condition corrected and rate window elapsed: same requestId succeeds with 1 POST.
  clock.advance(f7Send.F7_CHAT_INTERVAL_MS);
  assert.deepEqual(
    await controller.send({ agentId: AGENT_1, input: makeInput({ requestId: reqId(1) }) }),
    { ok: true },
  );
  assert.equal(lark.requests.filter(r => r.path.includes("/im/v1/messages")).length, 1);
});

test("F7b-03e unbind during real SDK token fetch before message POST returns F7_CARD_UNAVAILABLE with zero POSTs and leaves requestId unsettled", async t => {
  const h = await createWireHarness(t);
  h.lark.chat = () => ({ body: { code: 0, data: { chat_mode: "group" } } });

  const tokenEntered = Promise.withResolvers<void>();
  const tokenRelease = Promise.withResolvers<void>();
  let tokenCalls = 0;
  h.lark.token = async () => {
    const token = { body: { code: 0, tenant_access_token: "fake-token", expire: 7200 } };
    if (++tokenCalls === 2) {
      tokenEntered.resolve();
      await tokenRelease.promise;
    }
    return token;
  };

  const pending = h.controller.send({ agentId: AGENT_1, input: makeInput({ requestId: reqId(1) }) });
  await tokenEntered.promise;
  assert.equal(h.lark.requests.filter(r => r.path.includes("/im/v1/messages")).length, 0);

  // Mutate bindings in place on the same session object.
  (h.session as Extract<F7SessionSnapshot, { kind: "ready" }>).bindings = [];
  tokenRelease.resolve();

  const result = await pending;
  assert.deepEqual(result, { ok: false, code: "F7_CARD_UNAVAILABLE", retryAfterMs: null });
  assert.equal(h.lark.requests.filter(r => r.path.includes("/im/v1/messages")).length, 0);
  assert.equal(h.controller.counts().settled, 0);
  assert.equal(h.controller.counts().inFlight, false);

  // Re-establish matching binding and advance 60s: same requestId succeeds with 1 POST.
  (h.session as Extract<F7SessionSnapshot, { kind: "ready" }>).bindings = [makeBinding()];
  h.clock.advance(f7Send.F7_CHAT_INTERVAL_MS);
  assert.deepEqual(
    await h.controller.send({ agentId: AGENT_1, input: makeInput({ requestId: reqId(1) }) }),
    { ok: true },
  );
  assert.equal(h.lark.requests.filter(r => r.path.includes("/im/v1/messages")).length, 1);
});

test("F7b-03f zero await between final wire-level guard and real SDK Axios message POST dispatch", async t => {
  await t.test("real Axios Node adapter dispatches http.request before guard microtask", async st => {
    let messageCount = 0;
    const { channel, clock } = await createLocalhostChannel(st, (req, res) => {
      const reqPath = (req.url ?? "/").split("?")[0];
      assert.equal(reqPath, "/open-apis/im/v1/messages");
      assert.equal(req.method, "POST");
      messageCount++;
      res.end(JSON.stringify({ code: 0, data: { message_id: `om_${messageCount}` } }));
    });

    let microtaskRanSinceLastRead = false;
    const observedInNodeHttp: boolean[] = [];
    const nodeRequest = http.request;
    st.mock.method(http, "request", (function (this: unknown, ...args: unknown[]) {
      const options = args[0];
      if (
        typeof options === "object" &&
        options !== null &&
        "method" in options &&
        (options as { method?: unknown }).method === "POST" &&
        "path" in options &&
        typeof (options as { path?: unknown }).path === "string" &&
        (options as { path: string }).path.split("?")[0] === "/open-apis/im/v1/messages"
      ) {
        observedInNodeHttp.push(microtaskRanSinceLastRead);
      }
      return Reflect.apply(nodeRequest, this, args);
    }) as typeof http.request);

    const session: F7SessionSnapshot = {
      kind: "ready",
      appId: APP_1,
      generation: 1,
      source: channel,
      bindings: [makeBinding()],
    };
    const controller = f7Send.createF7SendController({
      nowMs: clock.nowMs,
      getRegistry: () => ({ version: 1, cards: [makeTemplate()] }),
      readSession: () => {
        microtaskRanSinceLastRead = false;
        queueMicrotask(() => { microtaskRanSinceLastRead = true; });
        return session;
      },
      renderCard: stubRender,
    });

    // 1. Fresh token path (token exchange happens asynchronously before wire guard + POST).
    assert.deepEqual(
      await controller.send({ agentId: AGENT_1, input: makeInput({ requestId: reqId(1) }) }),
      { ok: true },
    );
    // 2. Cached token path.
    clock.advance(f7Send.F7_CHAT_INTERVAL_MS);
    assert.deepEqual(
      await controller.send({ agentId: AGENT_1, input: makeInput({ requestId: reqId(2) }) }),
      { ok: true },
    );

    assert.deepEqual(observedInNodeHttp, [false, false]);
    assert.equal(messageCount, 2);
  });

  await t.test("FakeLarkHttp explicit synchronous mode dispatches adapter before guard microtask", async st => {
    const lark = new FakeLarkHttp();
    const clock = new MonotonicClock();
    const baseDeps = await lark.install(st, undefined, { synchronous: true });
    const channel = new FeishuChannel(
      { appId: APP_1, appSecret: "s3cr3t" },
      { ...baseDeps, now: clock.nowMs },
    );
    lark.chat = () => ({ body: { code: 0, data: { chat_mode: "group" } } });

    let microtaskRanSinceLastRead = false;
    const observedInWireSend: boolean[] = [];
    lark.send = () => {
      observedInWireSend.push(microtaskRanSinceLastRead);
      return { body: { code: 0, data: { message_id: `om_${observedInWireSend.length}` } } };
    };

    const session: F7SessionSnapshot = {
      kind: "ready",
      appId: APP_1,
      generation: 1,
      source: channel,
      bindings: [makeBinding()],
    };
    const controller = f7Send.createF7SendController({
      nowMs: clock.nowMs,
      getRegistry: () => ({ version: 1, cards: [makeTemplate()] }),
      readSession: () => {
        microtaskRanSinceLastRead = false;
        queueMicrotask(() => { microtaskRanSinceLastRead = true; });
        return session;
      },
      renderCard: stubRender,
    });

    assert.deepEqual(
      await controller.send({ agentId: AGENT_1, input: makeInput({ requestId: reqId(1) }) }),
      { ok: true },
    );
    clock.advance(f7Send.F7_CHAT_INTERVAL_MS);
    assert.deepEqual(
      await controller.send({ agentId: AGENT_1, input: makeInput({ requestId: reqId(2) }) }),
      { ok: true },
    );

    assert.deepEqual(observedInWireSend, [false, false]);
  });
});

test("F7b-03h per-request wire guard isolates overlapping controllers on shared FeishuChannel and rejects unguarded F7 requests", async t => {
  await t.test("superseded controller stopped during token fetch stays STOPPED with zero POSTs while replacement proceeds", async st => {
    const lark = new FakeLarkHttp();
    const clock = new MonotonicClock();
    const baseDeps = await lark.install(st);
    const channel = new FeishuChannel(
      { appId: APP_1, appSecret: "s3cr3t" },
      { ...baseDeps, now: clock.nowMs },
    );

    const waitingOld = Promise.withResolvers<void>();
    const allowOld = Promise.withResolvers<void>();
    const waitingReplacement = Promise.withResolvers<void>();
    const allowReplacement = Promise.withResolvers<void>();
    lark.chat = () => ({ body: { code: 0, data: { chat_mode: "group" } } });
    let tokenCalls = 0;
    lark.token = async () => {
      const idx = ++tokenCalls;
      if (idx === 2) {
        waitingOld.resolve();
        await allowOld.promise;
      } else if (idx === 3) {
        waitingReplacement.resolve();
        await allowReplacement.promise;
      }
      return { body: { code: 0, tenant_access_token: "fake-token", expire: 7200 } };
    };

    const makectl = () => {
      const session: F7SessionSnapshot = {
        kind: "ready",
        appId: APP_1,
        generation: 1,
        source: channel,
        bindings: [makeBinding()],
      };
      return f7Send.createF7SendController({
        nowMs: clock.nowMs,
        getRegistry: () => ({ version: 1, cards: [makeTemplate()] }),
        readSession: () => session,
        renderCard: stubRender,
      });
    };

    const oldCtl = makectl();
    const pendingOld = oldCtl.send({ agentId: AGENT_1, input: makeInput({ requestId: reqId(1) }) });
    await waitingOld.promise;
    oldCtl.stop();

    const replacementCtl = makectl();
    const pendingReplacement = replacementCtl.send({ agentId: AGENT_1, input: makeInput({ requestId: reqId(2) }) });
    await waitingReplacement.promise;

    const messagePosts = () => lark.requests.filter(r => r.method === "POST" && r.path.includes("/im/v1/messages"));
    assert.equal(messagePosts().length, 0);

    allowOld.resolve();
    const oldResult = await pendingOld;
    assert.deepEqual(oldResult, { ok: false, code: "STOPPED", retryAfterMs: null });
    assert.equal(messagePosts().length, 0);
    assert.equal(oldCtl.counts().settled, 0);

    allowReplacement.resolve();
    const replacementResult = await pendingReplacement;
    assert.deepEqual(replacementResult, { ok: true });
    assert.equal(messagePosts().length, 1);
  });

  await t.test("f7Card client rejects message.create without attached per-request guard and issues zero POSTs", async st => {
    const lark = new FakeLarkHttp();
    const baseDeps = await lark.install(st);
    const f7Client = baseDeps.createClient({ appId: APP_1, appSecret: "s3cr3t" }, undefined, "f7Card");

    await assert.rejects(
      f7Client.im.v1.message.create({
        params: { receive_id_type: "chat_id" },
        data: { receive_id: CHAT_1, msg_type: "interactive", content: "{}", uuid: "f7:unguarded" },
      }),
    );
    assert.equal(lark.requests.filter(r => r.path.includes("/im/v1/messages")).length, 0);
  });
});

test("F7b-03i F7 transport disables auto-redirect on 3xx and settles SEND_UNCERTAIN while legacy sendCard keeps redirect behavior", async t => {
  await t.test("307 after unbind during first POST sends only 1 POST and settles SEND_UNCERTAIN", async st => {
    let sessionRef: F7SessionSnapshot;
    const paths: Array<[string | undefined, string]> = [];
    const { channel, clock } = await createLocalhostChannel(st, (req, res) => {
      const reqPath = (req.url ?? "/").split("?")[0];
      paths.push([req.method, reqPath]);
      if (reqPath === "/open-apis/im/v1/messages") {
        sessionRef = { ...sessionRef, kind: "ready", appId: APP_1, generation: 1, source: channel, bindings: [] };
        res.writeHead(307, { Location: "/redirected-message" });
        res.end();
        return;
      }
      res.end(JSON.stringify({ code: 0, data: { message_id: "om_redirected" } }));
    });
    sessionRef = {
      kind: "ready",
      appId: APP_1,
      generation: 1,
      source: channel,
      bindings: [makeBinding()],
    };
    const controller = f7Send.createF7SendController({
      nowMs: clock.nowMs,
      getRegistry: () => ({ version: 1, cards: [makeTemplate()] }),
      readSession: () => sessionRef,
      renderCard: stubRender,
    });

    const result = await controller.send({ agentId: AGENT_1, input: makeInput({ requestId: reqId(1) }) });
    assert.deepEqual(paths, [["POST", "/open-apis/im/v1/messages"]]);
    assert.deepEqual(result, { ok: false, code: "SEND_UNCERTAIN", retryAfterMs: null });
    assert.equal(controller.counts().settled, 1);

    // Restoring binding and replaying same requestId reads cached SEND_UNCERTAIN with zero extra POSTs.
    sessionRef = { kind: "ready", appId: APP_1, generation: 1, source: channel, bindings: [makeBinding()] };
    assert.deepEqual(
      await controller.send({ agentId: AGENT_1, input: makeInput({ requestId: reqId(1) }) }),
      { ok: false, code: "SEND_UNCERTAIN", retryAfterMs: null },
    );
    assert.deepEqual(paths, [["POST", "/open-apis/im/v1/messages"]]);
  });

  await t.test("307 with business error code body still settles SEND_UNCERTAIN rather than FEISHU_REJECTED", async st => {
    const paths: string[] = [];
    const { channel, clock } = await createLocalhostChannel(st, (req, res) => {
      const reqPath = (req.url ?? "/").split("?")[0];
      paths.push(reqPath);
      if (reqPath === "/open-apis/im/v1/messages") {
        res.writeHead(307, { Location: "/redirected-message" });
        res.end(JSON.stringify({ code: 230001, msg: "moved" }));
        return;
      }
      res.end(JSON.stringify({ code: 0, data: { message_id: "om_redirected" } }));
    });
    const controller = f7Send.createF7SendController({
      nowMs: clock.nowMs,
      getRegistry: () => ({ version: 1, cards: [makeTemplate()] }),
      readSession: () => ({
        kind: "ready",
        appId: APP_1,
        generation: 1,
        source: channel,
        bindings: [makeBinding()],
      }),
      renderCard: stubRender,
    });

    const result = await controller.send({ agentId: AGENT_1, input: makeInput({ requestId: reqId(2) }) });
    assert.deepEqual(paths, ["/open-apis/im/v1/messages"]);
    assert.deepEqual(result, { ok: false, code: "SEND_UNCERTAIN", retryAfterMs: null });
    assert.equal(controller.counts().settled, 1);
  });

  await t.test("legacy sendCard still follows 307 redirect unchanged", async st => {
    const paths: string[] = [];
    const { channel } = await createLocalhostChannel(st, (req, res) => {
      const reqPath = (req.url ?? "/").split("?")[0];
      paths.push(reqPath);
      if (reqPath === "/open-apis/im/v1/messages") {
        res.writeHead(307, { Location: "/redirected-message" });
        res.end();
        return;
      }
      res.end(JSON.stringify({ code: 0, data: { message_id: "om_redirected" } }));
    });

    const legacy = await channel.sendCard(CHAT_1, { schema: "2.0" }, "legacy-uuid-1");
    assert.deepEqual(legacy, { kind: "sent", messageId: "om_redirected" });
    assert.deepEqual(paths, ["/open-apis/im/v1/messages", "/redirected-message"]);
  });
});

test("F7b-03j FakeLarkHttp preserves default async scheduling unless synchronous opt-in is passed", async t => {
  await t.test("default install runs queued microtask before adapter", async st => {
    const fake = new FakeLarkHttp();
    await fake.install(st);
    const sdk = await loadLark();
    const events: string[] = [];
    fake.token = () => {
      events.push("adapter");
      return { body: { code: 0, tenant_access_token: "fake-token", expire: 7200 } };
    };
    queueMicrotask(() => events.push("microtask"));
    await sdk.defaultHttpInstance.post("https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal", {});
    assert.deepEqual(events, ["microtask", "adapter"]);
  });

  await t.test("explicit synchronous option runs adapter before queued microtask", async st => {
    const fake = new FakeLarkHttp();
    await fake.install(st, undefined, { synchronous: true });
    const sdk = await loadLark();
    const events: string[] = [];
    fake.token = () => {
      events.push("adapter");
      return { body: { code: 0, tenant_access_token: "fake-token", expire: 7200 } };
    };
    queueMicrotask(() => events.push("microtask"));
    await sdk.defaultHttpInstance.post("https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal", {});
    assert.deepEqual(events, ["adapter", "microtask"]);
  });
});

test("F7b-04 wire POST uses interactive type, single card, scoped SHA-256 uuid, canonical section order, and no callback or disclosure fields", async t => {
  const { lark, controller } = await createWireHarness(t);
  lark.chat = () => ({ body: { code: 0, data: { chat_mode: "group", name: "Ops" } } });

  const renderSeenOrder: string[] = [];

  // Verify f7MessageUuid deterministic scoping across all 4 dimensions.
  const id = reqId(42);
  const expectedUuid = "f7:" + createHash("sha256").update(JSON.stringify([APP_1, AGENT_1, "news.daily", id])).digest("hex").slice(0, 40);
  assert.match(expectedUuid, /^f7:[0-9a-f]{40}$/);
  assert.equal(f7Send.f7MessageUuid(APP_1, AGENT_1, "news.daily", id), expectedUuid);
  assert.notEqual(f7Send.f7MessageUuid(APP_2, AGENT_1, "news.daily", id), expectedUuid);
  assert.notEqual(f7Send.f7MessageUuid(APP_1, AGENT_2, "news.daily", id), expectedUuid);
  assert.notEqual(f7Send.f7MessageUuid(APP_1, AGENT_1, "coding.roadmap", id), expectedUuid);
  assert.notEqual(f7Send.f7MessageUuid(APP_1, AGENT_1, "news.daily", reqId(43)), expectedUuid);

  // Also test reversed input sections passed to renderCard via custom harness.
  const h = createHarness({
    renderCard: (template, input) => {
      renderSeenOrder.push(...input.sections.map(s => s.key));
      return stubRender(template, input);
    },
  });
  const reversed = makeInput({
    requestId: id,
    sections: [
      { key: "follow-up", items: ["Check C"] },
      { key: "headlines", items: ["Item A", "Item B"] },
    ],
  });
  assert.deepEqual(await h.controller.send({ agentId: AGENT_1, input: reversed }), { ok: true });
  assert.deepEqual(renderSeenOrder, ["headlines", "follow-up"]);

  // Verify full wire POST shape via real FeishuChannel + FakeLarkHttp.
  assert.deepEqual(await controller.send({ agentId: AGENT_1, input: reversed }), { ok: true });
  const posts = lark.requests.filter(r => r.method === "POST" && r.path.includes("/im/v1/messages"));
  assert.equal(posts.length, 1);
  assert.deepEqual(posts[0]?.params, { receive_id_type: "chat_id" });
  const wireBody = posts[0]?.body as Record<string, unknown>;
  assert.deepEqual(Object.keys(wireBody).sort(), ["content", "msg_type", "receive_id", "uuid"]);
  assert.equal(wireBody.msg_type, "interactive");
  assert.equal(wireBody.receive_id, CHAT_1);
  assert.equal(wireBody.uuid, expectedUuid);

  const wireJson = JSON.stringify(wireBody);
  for (const forbidden of ["action", "callback", APP_1, "s3cr3t", AGENT_1, "ou_owner_1", id]) {
    assert.equal(wireJson.includes(forbidden), false, `wire body leaked ${forbidden}`);
  }
});

test("F7b-05a concurrent duplicate same-key same-content returns F7_BUSY and sends at most one POST", async () => {
  const h = createHarness();
  const groupEntered = Promise.withResolvers<void>();
  const groupRelease = Promise.withResolvers<boolean>();
  const sendEntered = Promise.withResolvers<void>();
  const sendRelease = Promise.withResolvers<SendResult>();

  h.fakePort.setGroup(async () => {
    groupEntered.resolve();
    return groupRelease.promise;
  });
  h.fakePort.setSend(async () => {
    sendEntered.resolve();
    return sendRelease.promise;
  });

  const reversedSameContent = makeInput({
    sections: [
      { key: "follow-up", items: ["Check C"] },
      { key: "headlines", items: ["Item A", "Item B"] },
    ],
  });

  const first = h.controller.send({ agentId: AGENT_1, input: makeInput() });
  await groupEntered.promise;

  // Duplicate while waiting on isCardGroup.
  assert.deepEqual(
    await h.controller.send({ agentId: AGENT_1, input: reversedSameContent }),
    { ok: false, code: "F7_BUSY", retryAfterMs: null },
  );

  groupRelease.resolve(true);
  await sendEntered.promise;

  // Duplicate while waiting on sendCard.
  assert.deepEqual(
    await h.controller.send({ agentId: AGENT_1, input: makeInput() }),
    { ok: false, code: "F7_BUSY", retryAfterMs: null },
  );

  sendRelease.resolve({ kind: "sent", messageId: "om_once" });
  assert.deepEqual(await first, { ok: true });
  assert.equal(h.fakePort.sendCalls.length, 1);
});

test("F7b-05b settled duplicate replays from cache without POST and still checks current auth and binding", async () => {
  const variants: Array<{ name: string; sendResult: SendResult; expected: unknown; advanceMs?: number; expectedAfter?: unknown }> = [
    { name: "sent", sendResult: { kind: "sent", messageId: "om_1" }, expected: { ok: true } },
    { name: "rejected", sendResult: { kind: "rejected", code: "FEISHU_42" }, expected: { ok: false, code: "FEISHU_REJECTED", retryAfterMs: null } },
    {
      name: "rate_limited",
      sendResult: { kind: "rate_limited", retryAfterMs: 4000 },
      expected: { ok: false, code: "FEISHU_RATE_LIMIT", retryAfterMs: 4000 },
      advanceMs: 2500,
      expectedAfter: { ok: false, code: "FEISHU_RATE_LIMIT", retryAfterMs: 1500 },
    },
    { name: "unknown", sendResult: { kind: "unknown" }, expected: { ok: false, code: "SEND_UNCERTAIN", retryAfterMs: null } },
  ];

  for (const variant of variants) {
    const h = createHarness();
    h.fakePort.setSend(() => variant.sendResult);
    const first = await h.controller.send({ agentId: AGENT_1, input: makeInput() });
    assert.deepEqual(first, variant.expected, variant.name);

    if (variant.advanceMs) h.clock.advance(variant.advanceMs);

    const reversedSameContent = makeInput({
      sections: [
        { key: "follow-up", items: ["Check C"] },
        { key: "headlines", items: ["Item A", "Item B"] },
      ],
    });
    const replay = await h.controller.send({ agentId: AGENT_1, input: reversedSameContent });
    assert.deepEqual(replay, variant.expectedAfter ?? variant.expected, variant.name);
    assert.equal(h.fakePort.groupCalls.length, 1, variant.name);
    assert.equal(h.fakePort.sendCalls.length, 1, variant.name);

    if (variant.name === "rate_limited") {
      h.clock.advance(5000);
      assert.deepEqual(
        await h.controller.send({ agentId: AGENT_1, input: makeInput() }),
        { ok: false, code: "FEISHU_RATE_LIMIT", retryAfterMs: 0 },
      );
    }
  }

  // Auth & binding gate still applies on cache hit.
  const hGate = createHarness();
  assert.deepEqual(await hGate.controller.send({ agentId: AGENT_1, input: makeInput() }), { ok: true });

  hGate.setSession({ kind: "ready", appId: APP_1, generation: 1, source: hGate.fakePort.port, bindings: [] });
  assert.deepEqual(
    await hGate.controller.send({ agentId: AGENT_1, input: makeInput() }),
    { ok: false, code: "F7_CARD_UNAVAILABLE", retryAfterMs: null },
  );

  hGate.setSession({ kind: "ready", appId: APP_1, generation: 1, source: hGate.fakePort.port, bindings: [makeBinding({ boundAt: BOUND_AT_2 })] });
  assert.deepEqual(
    await hGate.controller.send({ agentId: AGENT_1, input: makeInput() }),
    { ok: false, code: "F7_CARD_UNAVAILABLE", retryAfterMs: null },
  );

  hGate.setSession({ kind: "ready", appId: APP_2, generation: 2, source: hGate.fakePort.port, bindings: [makeBinding()] });
  assert.deepEqual(
    await hGate.controller.send({ agentId: AGENT_1, input: makeInput() }),
    { ok: false, code: "F7_CARD_UNAVAILABLE", retryAfterMs: null },
  );

  hGate.setSession({ kind: "ready", appId: APP_1, generation: 1, source: hGate.fakePort.port, bindings: [makeBinding({ ownerOpenId: "ou_new_owner" })] });
  assert.deepEqual(
    await hGate.controller.send({ agentId: AGENT_1, input: makeInput() }),
    { ok: false, code: "F7_REQUEST_CONFLICT", retryAfterMs: null },
  );

  hGate.setSession({ kind: "ready", appId: APP_1, generation: 1, source: hGate.fakePort.port, bindings: [makeBinding()] });
  hGate.setRegistry({ version: 1, cards: [] });
  assert.deepEqual(
    await hGate.controller.send({ agentId: AGENT_1, input: makeInput() }),
    { ok: false, code: "F7_CARD_UNAVAILABLE", retryAfterMs: null },
  );
  assert.equal(hGate.fakePort.sendCalls.length, 1);
});

test("F7b-05c same key with different content returns F7_REQUEST_CONFLICT without overwriting in-flight or settled result", async () => {
  const h = createHarness();
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<SendResult>();
  h.fakePort.setSend(async () => {
    entered.resolve();
    return release.promise;
  });

  const firstInput = makeInput();
  const secondInput = makeInput({
    sections: [
      { key: "headlines", items: ["Tampered Item"] },
      { key: "follow-up", items: ["Check C"] },
    ],
  });

  const first = h.controller.send({ agentId: AGENT_1, input: firstInput });
  await entered.promise;

  assert.deepEqual(
    await h.controller.send({ agentId: AGENT_1, input: secondInput }),
    { ok: false, code: "F7_REQUEST_CONFLICT", retryAfterMs: null },
  );

  release.resolve({ kind: "sent", messageId: "om_1" });
  assert.deepEqual(await first, { ok: true });

  assert.deepEqual(
    await h.controller.send({ agentId: AGENT_1, input: secondInput }),
    { ok: false, code: "F7_REQUEST_CONFLICT", retryAfterMs: null },
  );
  assert.deepEqual(await h.controller.send({ agentId: AGENT_1, input: firstInput }), { ok: true });
  assert.equal(h.fakePort.sendCalls.length, 1);
});

test("F7b-06a concurrent different key immediately returns F7_BUSY without queueing or consuming quota", async () => {
  const h = createHarness({
    registry: {
      version: 1,
      cards: [
        makeTemplate({ id: "news.daily", binding: { agentId: AGENT_1, chatId: CHAT_1, boundAt: BOUND_AT_1 } }),
        makeTemplate({ id: "coding.roadmap", binding: { agentId: AGENT_2, chatId: CHAT_2, boundAt: BOUND_AT_1 } }),
      ],
    },
  });
  h.setSession({
    kind: "ready",
    appId: APP_1,
    generation: 1,
    source: h.fakePort.port,
    bindings: [
      makeBinding({ agentId: AGENT_1, chatId: CHAT_1 }),
      makeBinding({ agentId: AGENT_2, chatId: CHAT_2 }),
    ],
  });

  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<boolean>();
  h.fakePort.setGroup(async () => {
    entered.resolve();
    return release.promise;
  });

  const inFlight = h.controller.send({ agentId: AGENT_1, input: makeInput({ cardId: "news.daily", requestId: reqId(1) }) });
  await entered.promise;

  assert.deepEqual(
    await h.controller.send({ agentId: AGENT_2, input: makeInput({ cardId: "coding.roadmap", requestId: reqId(2) }) }),
    { ok: false, code: "F7_BUSY", retryAfterMs: null },
  );
  assert.equal(h.fakePort.groupCalls.length, 1);

  release.resolve(true);
  assert.deepEqual(await inFlight, { ok: true });
});

test("F7b-06b global 10s and per-group 60s exact boundaries, (appId, chatId) scoping, and admission-time anchor", async () => {
  const clock = new MonotonicClock();
  const h = createHarness({
    clock,
    registry: {
      version: 1,
      cards: [
        makeTemplate({ id: "news.daily", binding: { agentId: AGENT_1, chatId: CHAT_1, boundAt: BOUND_AT_1 } }),
        makeTemplate({ id: "coding.roadmap", binding: { agentId: AGENT_2, chatId: CHAT_2, boundAt: BOUND_AT_1 } }),
      ],
    },
  });
  h.setSession({
    kind: "ready",
    appId: APP_1,
    generation: 1,
    source: h.fakePort.port,
    bindings: [
      makeBinding({ agentId: AGENT_1, chatId: CHAT_1 }),
      makeBinding({ agentId: AGENT_2, chatId: CHAT_2 }),
    ],
  });

  // Admit at t=0, advance 3000ms before completion (settled at t=3000).
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<SendResult>();
  h.fakePort.setSend(async () => {
    entered.resolve();
    return release.promise;
  });
  const first = h.controller.send({ agentId: AGENT_1, input: makeInput({ cardId: "news.daily", requestId: reqId(1) }) });
  await entered.promise;
  clock.advance(3000);
  release.resolve({ kind: "sent", messageId: "om_1" });
  assert.deepEqual(await first, { ok: true });

  h.fakePort.setSend(() => ({ kind: "sent", messageId: "om_2" }));

  // Global interval is anchored at admission t=0 (expires at t=10_000, not t=13_000).
  clock.advance(6999); // +9_999 from admission
  assert.deepEqual(
    await h.controller.send({ agentId: AGENT_2, input: makeInput({ cardId: "coding.roadmap", requestId: reqId(2) }) }),
    { ok: false, code: "FEISHU_RATE_LIMIT", retryAfterMs: 1 },
  );
  clock.advance(1); // +10_000 from admission
  assert.deepEqual(
    await h.controller.send({ agentId: AGENT_2, input: makeInput({ cardId: "coding.roadmap", requestId: reqId(3) }) }),
    { ok: true },
  );

  // Per-group interval 60s anchored at admission t=0 for (APP_1, CHAT_1).
  clock.advance(49_999); // +59_999 from admission
  assert.deepEqual(
    await h.controller.send({ agentId: AGENT_1, input: makeInput({ cardId: "news.daily", requestId: reqId(4) }) }),
    { ok: false, code: "FEISHU_RATE_LIMIT", retryAfterMs: 1 },
  );
  clock.advance(1); // +60_000 from admission
  assert.deepEqual(
    await h.controller.send({ agentId: AGENT_1, input: makeInput({ cardId: "news.daily", requestId: reqId(5) }) }),
    { ok: true },
  );

  // (appId, chatId) scoping: switching appId to APP_2 on same CHAT_1 at +10s is not blocked by APP_1's 60s chat limit.
  clock.advance(10_000);
  h.setRegistry({
    version: 1,
    cards: [makeTemplate({ id: "news.daily", appId: APP_2, binding: { agentId: AGENT_1, chatId: CHAT_1, boundAt: BOUND_AT_1 } })],
  });
  h.setSession({
    kind: "ready",
    appId: APP_2,
    generation: 2,
    source: h.fakePort.port,
    bindings: [makeBinding()],
  });
  assert.deepEqual(
    await h.controller.send({ agentId: AGENT_1, input: makeInput({ cardId: "news.daily", requestId: reqId(6) }) }),
    { ok: true },
  );
});

test("F7b-06c monotonic nowMs port isolates rate limits, TTL, and retry countdown from wall-clock shifts and clamps backward regressions", async t => {
  const monoClock = new MonotonicClock(1000.4);
  let wallTime = 1_700_000_000_000;
  const { lark, controller } = await createWireHarness(t, {
    clock: monoClock,
    wallNow: () => wallTime,
  });
  lark.chat = () => ({ body: { code: 0, data: { chat_mode: "group" } } });

  // 1. Initial send succeeds at fractional monotonic timestamp 1000.4.
  assert.deepEqual(
    await controller.send({ agentId: AGENT_1, input: makeInput({ requestId: reqId(1) }) }),
    { ok: true },
  );
  assert.equal(lark.sent.length, 1);

  // 2. Wall-clock rollback (-120s) and forward jump (+700s) do not affect rate limits or 10m TTL.
  wallTime -= 120_000;
  assert.deepEqual(
    await controller.send({ agentId: AGENT_1, input: makeInput({ requestId: reqId(2) }) }),
    { ok: false, code: "FEISHU_RATE_LIMIT", retryAfterMs: 60_000 },
  );
  wallTime += 700_000;
  assert.deepEqual(
    await controller.send({ agentId: AGENT_1, input: makeInput({ requestId: reqId(1) }) }),
    { ok: true },
  );
  assert.equal(lark.sent.length, 1);

  // 3. Monotonic clock backward regression is clamped instead of stretching retryAfterMs to 180s.
  monoClock.set(1000.4 - 120_000);
  assert.deepEqual(
    await controller.send({ agentId: AGENT_1, input: makeInput({ requestId: reqId(3) }) }),
    { ok: false, code: "FEISHU_RATE_LIMIT", retryAfterMs: 60_000 },
  );

  // Fractional boundary: 0.9ms remaining rounds up to integer 1ms, then +0.9ms succeeds.
  monoClock.set(1000.4 + 59_999.1);
  assert.deepEqual(
    await controller.send({ agentId: AGENT_1, input: makeInput({ requestId: reqId(3) }) }),
    { ok: false, code: "FEISHU_RATE_LIMIT", retryAfterMs: 1 },
  );
  monoClock.set(1000.4 + 60_000);
  assert.deepEqual(
    await controller.send({ agentId: AGENT_1, input: makeInput({ requestId: reqId(3) }) }),
    { ok: true },
  );
  assert.equal(lark.sent.length, 2);

  // 4. Channel layer parses HTTP-date Retry-After against wall clock; controller countdown stays monotonic.
  monoClock.advance(f7Send.F7_CHAT_INTERVAL_MS);
  wallTime = 1000;
  lark.sendResults.push({ status: 429, headers: { "Retry-After": "Thu, 01 Jan 1970 00:00:10 GMT" }, body: {} });
  assert.deepEqual(
    await controller.send({ agentId: AGENT_1, input: makeInput({ requestId: reqId(4) }) }),
    { ok: false, code: "FEISHU_RATE_LIMIT", retryAfterMs: 9000 },
  );

  wallTime += 60_000;
  monoClock.advance(2500);
  assert.deepEqual(
    await controller.send({ agentId: AGENT_1, input: makeInput({ requestId: reqId(4) }) }),
    { ok: false, code: "FEISHU_RATE_LIMIT", retryAfterMs: 6500 },
  );
});

test("F7b-07a settled results expire at exact 10-minute boundary from settlement time and clean up expired group limit keys", async () => {
  const clock = new MonotonicClock();
  const h = createHarness({ clock });

  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<SendResult>();
  h.fakePort.setSend(async () => {
    entered.resolve();
    return release.promise;
  });

  const first = h.controller.send({ agentId: AGENT_1, input: makeInput({ requestId: reqId(1) }) });
  await entered.promise;
  clock.advance(5000); // settled at +5000
  release.resolve({ kind: "sent", messageId: "om_1" });
  assert.deepEqual(await first, { ok: true });
  assert.deepEqual(h.controller.counts(), { settled: 1, chatLimits: 1, inFlight: false });

  h.fakePort.setSend(() => ({ kind: "sent", messageId: "om_2" }));

  // 1ms before 10-minute TTL from settlement: still cached, chatLimit pruned on access.
  clock.advance(f7Send.F7_RESULT_TTL_MS - 1);
  assert.deepEqual(
    await h.controller.send({ agentId: AGENT_1, input: makeInput({ requestId: reqId(1) }) }),
    { ok: true },
  );
  assert.equal(h.fakePort.sendCalls.length, 1);
  assert.deepEqual(h.controller.counts(), { settled: 1, chatLimits: 0, inFlight: false });

  // At exact 600_000ms after settlement: old result expires and same requestId with new content performs a fresh POST.
  clock.advance(1);
  const newContent = makeInput({
    requestId: reqId(1),
    sections: [
      { key: "headlines", items: ["Fresh Item"] },
      { key: "follow-up", items: ["Check C"] },
    ],
  });
  assert.deepEqual(await h.controller.send({ agentId: AGENT_1, input: newContent }), { ok: true });
  assert.equal(h.fakePort.sendCalls.length, 2);
});

test("F7b-07b 64-entry result capacity returns F7_BUSY when full and ignores non-interval limit overrides", async () => {
  assert.equal(f7Send.F7_GLOBAL_INTERVAL_MS, 10_000);
  assert.equal(f7Send.F7_CHAT_INTERVAL_MS, 60_000);
  assert.equal(f7Send.F7_RESULT_TTL_MS, 600_000);
  assert.equal(f7Send.F7_MAX_RESULTS, 64);

  // Public createF7SendController ignores any extra limits object passed at runtime.
  const prodClock = new MonotonicClock();
  const prodPort = makeFakePort();
  const prodController = f7Send.createF7SendController({
    nowMs: prodClock.nowMs,
    getRegistry: () => ({ version: 1, cards: [makeTemplate()] }),
    readSession: () => ({
      kind: "ready",
      appId: APP_1,
      generation: 1,
      source: prodPort.port,
      bindings: [makeBinding()],
    }),
    renderCard: stubRender,
    limits: { resultTtlMs: 0, maxResults: 0 },
  } as F7SendControllerDeps);
  assert.deepEqual(await prodController.send({ agentId: AGENT_1, input: makeInput({ requestId: reqId(1) }) }), { ok: true });
  assert.deepEqual(await prodController.send({ agentId: AGENT_1, input: makeInput({ requestId: reqId(1) }) }), { ok: true });
  assert.equal(prodPort.sendCalls.length, 1);

  // Test-only interval factory allows driving 64 entries under the fixed 600_000ms TTL and 64 capacity.
  const clock = new MonotonicClock();
  const fakePort = makeFakePort();
  const controller = f7Send.createF7SendControllerForTest(
    {
      nowMs: clock.nowMs,
      getRegistry: () => ({ version: 1, cards: [makeTemplate()] }),
      readSession: () => ({
        kind: "ready",
        appId: APP_1,
        generation: 1,
        source: fakePort.port,
        bindings: [makeBinding()],
      }),
      renderCard: stubRender,
    },
    { globalIntervalMs: 1_000, chatIntervalMs: 1_000 },
  );

  for (let i = 1; i <= f7Send.F7_MAX_RESULTS; i++) {
    assert.deepEqual(
      await controller.send({ agentId: AGENT_1, input: makeInput({ requestId: reqId(i) }) }),
      { ok: true },
    );
    if (i < f7Send.F7_MAX_RESULTS) clock.advance(1_000);
  }
  assert.equal(controller.counts().settled, 64);

  clock.advance(1_000); // +64_000 from start
  const callsBeforeFull = fakePort.groupCalls.length;
  assert.deepEqual(
    await controller.send({ agentId: AGENT_1, input: makeInput({ requestId: reqId(65) }) }),
    { ok: false, code: "F7_BUSY", retryAfterMs: null },
  );
  assert.equal(fakePort.groupCalls.length, callsBeforeFull);

  // Replay of existing settled entry #1 still hits cache while full.
  assert.deepEqual(
    await controller.send({ agentId: AGENT_1, input: makeInput({ requestId: reqId(1) }) }),
    { ok: true },
  );

  // 1ms before key #1 expires: still full.
  clock.advance(f7Send.F7_RESULT_TTL_MS - 64_000 - 1);
  assert.deepEqual(
    await controller.send({ agentId: AGENT_1, input: makeInput({ requestId: reqId(65) }) }),
    { ok: false, code: "F7_BUSY", retryAfterMs: null },
  );

  // At exact expiry of key #1: pruned and 65th request succeeds.
  clock.advance(1);
  assert.deepEqual(
    await controller.send({ agentId: AGENT_1, input: makeInput({ requestId: reqId(65) }) }),
    { ok: true },
  );
  assert.equal(controller.counts().settled, 64);

  // In-flight release on default controller allows subsequent request once rate limit passes.
  const defClock = new MonotonicClock();
  const hDef = createHarness({ clock: defClock });
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<boolean>();
  hDef.fakePort.setGroup(async () => {
    entered.resolve();
    return release.promise;
  });
  const pending = hDef.controller.send({ agentId: AGENT_1, input: makeInput({ requestId: reqId(100) }) });
  await entered.promise;
  assert.deepEqual(
    await hDef.controller.send({ agentId: AGENT_1, input: makeInput({ requestId: reqId(101) }) }),
    { ok: false, code: "F7_BUSY", retryAfterMs: null },
  );
  release.resolve(false);
  assert.deepEqual(await pending, { ok: false, code: "F7_GROUP_UNVERIFIED", retryAfterMs: null });
  assert.equal(hDef.controller.counts().inFlight, false);
  defClock.advance(f7Send.F7_CHAT_INTERVAL_MS);
  hDef.fakePort.setGroup(() => true);
  assert.deepEqual(
    await hDef.controller.send({ agentId: AGENT_1, input: makeInput({ requestId: reqId(101) }) }),
    { ok: true },
  );
});

test("F7b-08 platform sent, rejected, rate_limited (relative ms and null), and unknown map per contract", async t => {
  const { lark, clock, controller } = await createWireHarness(t);
  lark.chat = () => ({ body: { code: 0, data: { chat_mode: "group" } } });

  const cases: Array<{ name: string; req: number; http: unknown; expected: unknown }> = [
    {
      name: "sent",
      req: 1,
      http: { body: { code: 0, data: { message_id: "om_ok" } } },
      expected: { ok: true },
    },
    {
      name: "rejected",
      req: 2,
      http: { status: 400, body: { code: 230001, msg: "rejected" } },
      expected: { ok: false, code: "FEISHU_REJECTED", retryAfterMs: null },
    },
    {
      name: "rate_limited 429 Retry-After",
      req: 3,
      http: { status: 429, headers: { "Retry-After": "5" }, body: {} },
      expected: { ok: false, code: "FEISHU_RATE_LIMIT", retryAfterMs: 5000 },
    },
    {
      name: "rate_limited 99991400 x-ogw-ratelimit-reset",
      req: 4,
      http: { status: 400, headers: { "x-ogw-ratelimit-reset": "7" }, body: { code: 99991400 } },
      expected: { ok: false, code: "FEISHU_RATE_LIMIT", retryAfterMs: 7000 },
    },
    {
      name: "rate_limited unknown retry time preserves null",
      req: 5,
      http: { body: { code: 230020 } },
      expected: { ok: false, code: "FEISHU_RATE_LIMIT", retryAfterMs: null },
    },
    {
      name: "unknown missing message_id",
      req: 6,
      http: { body: { code: 0, data: {} } },
      expected: { ok: false, code: "SEND_UNCERTAIN", retryAfterMs: null },
    },
    {
      name: "unknown timeout",
      req: 7,
      http: Object.assign(new Error("timeout"), { code: "ETIMEDOUT" }),
      expected: { ok: false, code: "SEND_UNCERTAIN", retryAfterMs: null },
    },
    {
      name: "unknown disconnect",
      req: 8,
      http: Object.assign(new Error("reset"), { code: "ECONNRESET" }),
      expected: { ok: false, code: "SEND_UNCERTAIN", retryAfterMs: null },
    },
  ];

  for (const item of cases) {
    lark.sendResults.push(item.http);
    const actual = await controller.send({ agentId: AGENT_1, input: makeInput({ requestId: reqId(item.req) }) });
    assert.deepEqual(F7SendOutputSchema.parse(actual), item.expected, item.name);
    if (item.req === 3) {
      clock.advance(2300);
      assert.deepEqual(
        F7SendOutputSchema.parse(await controller.send({ agentId: AGENT_1, input: makeInput({ requestId: reqId(3) }) })),
        { ok: false, code: "FEISHU_RATE_LIMIT", retryAfterMs: 2700 },
      );
      clock.advance(2700);
      assert.deepEqual(
        F7SendOutputSchema.parse(await controller.send({ agentId: AGENT_1, input: makeInput({ requestId: reqId(3) }) })),
        { ok: false, code: "FEISHU_RATE_LIMIT", retryAfterMs: 0 },
      );
      clock.advance(4000);
      assert.deepEqual(
        F7SendOutputSchema.parse(await controller.send({ agentId: AGENT_1, input: makeInput({ requestId: reqId(3) }) })),
        { ok: false, code: "FEISHU_RATE_LIMIT", retryAfterMs: 0 },
      );
    }
    if (item.req === 5) {
      assert.deepEqual(
        F7SendOutputSchema.parse(await controller.send({ agentId: AGENT_1, input: makeInput({ requestId: reqId(5) }) })),
        { ok: false, code: "FEISHU_RATE_LIMIT", retryAfterMs: null },
      );
    }
    clock.advance(f7Send.F7_CHAT_INTERVAL_MS);
  }
});

test("F7b-08b HTTP 200 business rate limits preserve Retry-After, x-ogw-ratelimit-reset, and HTTP-date headers and recompute cached remaining ms", async t => {
  let wallTime = 1000;
  const monoClock = new MonotonicClock();
  const { lark, channel, controller } = await createWireHarness(t, {
    clock: monoClock,
    wallNow: () => wallTime,
  });
  lark.chat = () => ({ body: { code: 0, data: { chat_mode: "group" } } });

  // 1. HTTP 200 + code 230020 + Retry-After: 5
  lark.sendResults.push({ status: 200, headers: { "Retry-After": "5" }, body: { code: 230020 } });
  assert.deepEqual(
    F7SendOutputSchema.parse(await controller.send({ agentId: AGENT_1, input: makeInput({ requestId: reqId(1) }) })),
    { ok: false, code: "FEISHU_RATE_LIMIT", retryAfterMs: 5000 },
  );
  monoClock.advance(2300);
  assert.deepEqual(
    F7SendOutputSchema.parse(await controller.send({ agentId: AGENT_1, input: makeInput({ requestId: reqId(1) }) })),
    { ok: false, code: "FEISHU_RATE_LIMIT", retryAfterMs: 2700 },
  );
  monoClock.advance(2700);
  assert.deepEqual(
    F7SendOutputSchema.parse(await controller.send({ agentId: AGENT_1, input: makeInput({ requestId: reqId(1) }) })),
    { ok: false, code: "FEISHU_RATE_LIMIT", retryAfterMs: 0 },
  );
  monoClock.advance(4000);
  assert.deepEqual(
    F7SendOutputSchema.parse(await controller.send({ agentId: AGENT_1, input: makeInput({ requestId: reqId(1) }) })),
    { ok: false, code: "FEISHU_RATE_LIMIT", retryAfterMs: 0 },
  );
  assert.equal(lark.sent.length, 1);

  // 2. HTTP 200 + code 99991400 + x-ogw-ratelimit-reset: 7
  monoClock.advance(f7Send.F7_CHAT_INTERVAL_MS);
  lark.sendResults.push({ status: 200, headers: { "x-ogw-ratelimit-reset": "7" }, body: { code: 99991400 } });
  assert.deepEqual(
    F7SendOutputSchema.parse(await controller.send({ agentId: AGENT_1, input: makeInput({ requestId: reqId(2) }) })),
    { ok: false, code: "FEISHU_RATE_LIMIT", retryAfterMs: 7000 },
  );
  monoClock.advance(3000);
  assert.deepEqual(
    F7SendOutputSchema.parse(await controller.send({ agentId: AGENT_1, input: makeInput({ requestId: reqId(2) }) })),
    { ok: false, code: "FEISHU_RATE_LIMIT", retryAfterMs: 4000 },
  );

  // 3. HTTP 200 + code 230020 + HTTP-date Retry-After
  monoClock.advance(f7Send.F7_CHAT_INTERVAL_MS);
  wallTime = 1000;
  lark.sendResults.push({ status: 200, headers: { "Retry-After": "Thu, 01 Jan 1970 00:00:10 GMT" }, body: { code: 230020 } });
  assert.deepEqual(
    F7SendOutputSchema.parse(await controller.send({ agentId: AGENT_1, input: makeInput({ requestId: reqId(3) }) })),
    { ok: false, code: "FEISHU_RATE_LIMIT", retryAfterMs: 9000 },
  );

  // 4. Existing channel.sendCard behavior remains unchanged for legacy callers.
  lark.sendResults.push(
    { body: { code: 0, data: { message_id: "om_legacy" } } },
    { status: 200, headers: { "Retry-After": "5" }, body: { code: 230020 } },
    { status: 429, headers: { "Retry-After": "5" }, body: {} },
  );
  assert.deepEqual(await channel.sendCard(CHAT_1, {}, "legacy-1"), { kind: "sent", messageId: "om_legacy" });
  assert.deepEqual(await channel.sendCard(CHAT_1, {}, "legacy-2"), { kind: "rate_limited", retryAfterMs: null });
  assert.deepEqual(await channel.sendCard(CHAT_1, {}, "legacy-3"), { kind: "rate_limited", retryAfterMs: 5000 });
});

test("F7b-09 pre-check input errors consume no quota; admitted verification failures consume quota without settling requestId", async () => {
  const clock = new MonotonicClock();
  let renderError = false;
  let oversize = false;
  const h = createHarness({
    clock,
    registry: {
      version: 1,
      cards: [
        makeTemplate({ id: "news.daily", binding: { agentId: AGENT_1, chatId: CHAT_1, boundAt: BOUND_AT_1 } }),
        makeTemplate({ id: "coding.roadmap", binding: { agentId: AGENT_2, chatId: CHAT_2, boundAt: BOUND_AT_1 } }),
      ],
    },
    renderCard: (template, input) => {
      if (renderError) return { ok: false, code: "F7_INVALID_DATA" };
      if (oversize) return { ok: true, card: { body: "x".repeat(F7_CARD_MAX_BYTES) } };
      return stubRender(template, input);
    },
  });
  h.setSession({
    kind: "ready",
    appId: APP_1,
    generation: 1,
    source: h.fakePort.port,
    bindings: [
      makeBinding({ agentId: AGENT_1, chatId: CHAT_1 }),
      makeBinding({ agentId: AGENT_2, chatId: CHAT_2 }),
    ],
  });

  // 1. Pre-check input failures consume zero quota.
  const badInputs: unknown[] = [
    { cardId: "news.daily", requestId: "NOT-A-UUID", sections: makeInput().sections },
    { cardId: "news.daily", requestId: reqId(1), sections: makeInput().sections, chatId: CHAT_1 },
    { cardId: "news.daily", requestId: reqId(1), sections: [{ key: "headlines", items: ["Only one section"] }] },
    { cardId: "news.daily", requestId: reqId(1), sections: [{ key: "headlines", items: ["1", "2", "3"] }, { key: "follow-up", items: ["1"] }] },
  ];
  for (const bad of badInputs) {
    assert.deepEqual(
      await h.controller.send({ agentId: AGENT_1, input: bad as F7SendInput }),
      { ok: false, code: "F7_INVALID_DATA", retryAfterMs: null },
    );
  }
  renderError = true;
  assert.deepEqual(
    await h.controller.send({ agentId: AGENT_1, input: makeInput({ requestId: reqId(1) }) }),
    { ok: false, code: "F7_INVALID_DATA", retryAfterMs: null },
  );
  renderError = false;
  oversize = true;
  assert.deepEqual(
    await h.controller.send({ agentId: AGENT_1, input: makeInput({ requestId: reqId(1) }) }),
    { ok: false, code: "F7_INVALID_DATA", retryAfterMs: null },
  );
  oversize = false;
  assert.equal(h.fakePort.groupCalls.length, 0);

  // 2. Admitted isCardGroup failure consumes global & group quota, without settling reqId(1).
  h.fakePort.setGroup(() => false);
  assert.deepEqual(
    await h.controller.send({ agentId: AGENT_1, input: makeInput({ requestId: reqId(1) }) }),
    { ok: false, code: "F7_GROUP_UNVERIFIED", retryAfterMs: null },
  );
  assert.equal(h.fakePort.sendCalls.length, 0);
  assert.equal(h.controller.counts().settled, 0);

  clock.advance(1000); // global limit applies to CHAT_2.
  assert.deepEqual(
    await h.controller.send({ agentId: AGENT_2, input: makeInput({ cardId: "coding.roadmap", requestId: reqId(2) }) }),
    { ok: false, code: "FEISHU_RATE_LIMIT", retryAfterMs: 9000 },
  );

  clock.advance(9000); // global clear, CHAT_1 per-group limit still active.
  assert.deepEqual(
    await h.controller.send({ agentId: AGENT_1, input: makeInput({ requestId: reqId(3) }) }),
    { ok: false, code: "FEISHU_RATE_LIMIT", retryAfterMs: 50000 },
  );

  // Fix condition and retry SAME reqId(1) once 60s elapses.
  clock.advance(50_000);
  h.fakePort.setGroup(() => true);
  assert.deepEqual(
    await h.controller.send({ agentId: AGENT_1, input: makeInput({ requestId: reqId(1) }) }),
    { ok: true },
  );
  assert.equal(h.fakePort.sendCalls.length, 1);

  // 3. Admitted post-isCardGroup abort consumes quota without settling reqId(4), allowing same reqId(4) later.
  clock.advance(f7Send.F7_CHAT_INTERVAL_MS);
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<boolean>();
  h.fakePort.setGroup(async () => {
    entered.resolve();
    return release.promise;
  });
  const ac = new AbortController();
  const pending = h.controller.send({ agentId: AGENT_1, input: makeInput({ requestId: reqId(4) }), signal: ac.signal });
  await entered.promise;
  ac.abort();
  release.resolve(true);
  assert.deepEqual(await pending, { ok: false, code: "STOPPED", retryAfterMs: null });
  assert.equal(h.fakePort.sendCalls.length, 1);
  assert.equal(h.controller.counts().settled, 1);

  clock.advance(f7Send.F7_CHAT_INTERVAL_MS);
  h.fakePort.setGroup(() => true);
  assert.deepEqual(
    await h.controller.send({ agentId: AGENT_1, input: makeInput({ requestId: reqId(4) }) }),
    { ok: true },
  );
  assert.equal(h.fakePort.sendCalls.length, 2);
});

test("F7b-10 isolated path, fresh empty cache after restart without auto-resend, and zero content or credential leakage in diagnostics and results", async t => {
  const warn = t.mock.method(console, "warn", () => {});

  // 1. Restart clears in-memory cache and never auto-resends.
  const h1 = createHarness();
  assert.deepEqual(await h1.controller.send({ agentId: AGENT_1, input: makeInput({ requestId: reqId(1) }) }), { ok: true });
  assert.deepEqual(await h1.controller.send({ agentId: AGENT_1, input: makeInput({ requestId: reqId(1) }) }), { ok: true });
  assert.equal(h1.fakePort.sendCalls.length, 1);

  const h2 = createHarness();
  assert.deepEqual(h2.controller.counts(), { settled: 0, chatLimits: 0, inFlight: false });
  assert.equal(h2.fakePort.sendCalls.length, 0);
  assert.deepEqual(await h2.controller.send({ agentId: AGENT_1, input: makeInput({ requestId: reqId(1) }) }), { ok: true });
  assert.equal(h2.fakePort.sendCalls.length, 1);

  // 2. Canaries in title, labels, items, chatId, ownerOpenId, requestId, appSecret, and thrown error messages never leak.
  const canaries = [
    "CANARY_TITLE_XYZ",
    "CANARY_LABEL_XYZ",
    "CANARY_ITEM_XYZ",
    "oc_canary_chat_999",
    "ou_canary_owner_999",
    "sec99canary",
    "RAW_ERROR_CANARY_XYZ",
  ];
  const lark = new FakeLarkHttp();
  const baseDeps = await lark.install(t);
  const clock = new MonotonicClock();
  const channel = new FeishuChannel(
    { appId: APP_1, appSecret: "sec99canary" },
    { ...baseDeps, now: clock.nowMs },
  );

  let throwRender = false;
  const tpl = makeTemplate({
    title: "CANARY_TITLE_XYZ",
    binding: { agentId: AGENT_1, chatId: "oc_canary_chat_999", boundAt: BOUND_AT_1 },
    sections: [{ key: "headlines", label: "CANARY_LABEL_XYZ", maxItems: 2 }],
  });
  const controller = f7Send.createF7SendController({
    nowMs: clock.nowMs,
    getRegistry: () => ({ version: 1, cards: [tpl] }),
    readSession: () => ({
      kind: "ready",
      appId: APP_1,
      generation: 1,
      source: channel,
      bindings: [makeBinding({ chatId: "oc_canary_chat_999", ownerOpenId: "ou_canary_owner_999" })],
    }),
    renderCard: (template, input) => {
      if (throwRender) throw new Error("RAW_ERROR_CANARY_XYZ");
      return stubRender(template, input);
    },
  });

  const canaryInput = (n: number) => makeInput({
    requestId: reqId(n),
    sections: [{ key: "headlines", items: ["CANARY_ITEM_XYZ"] }],
  });

  lark.chat = () => ({ body: { code: 0, data: { chat_mode: "group" } } });
  lark.sendResults.push(
    { body: { code: 0, data: { message_id: "om_1" } } },
    { status: 400, body: { code: 230001, msg: "RAW_ERROR_CANARY_XYZ" } },
    { status: 429, headers: { "Retry-After": "3" }, body: { msg: "RAW_ERROR_CANARY_XYZ" } },
    Object.assign(new Error("RAW_ERROR_CANARY_XYZ"), { code: "ECONNRESET" }),
  );

  const outputs: unknown[] = [];
  outputs.push(await controller.send({ agentId: AGENT_1, input: canaryInput(1) }));
  clock.advance(f7Send.F7_CHAT_INTERVAL_MS);
  outputs.push(await controller.send({ agentId: AGENT_1, input: canaryInput(2) }));
  clock.advance(f7Send.F7_CHAT_INTERVAL_MS);
  outputs.push(await controller.send({ agentId: AGENT_1, input: canaryInput(3) }));
  clock.advance(f7Send.F7_CHAT_INTERVAL_MS);
  outputs.push(await controller.send({ agentId: AGENT_1, input: canaryInput(4) }));
  clock.advance(f7Send.F7_CHAT_INTERVAL_MS);
  lark.chat = () => ({ body: { code: 0, data: { chat_mode: "p2p" } } });
  outputs.push(await controller.send({ agentId: AGENT_1, input: canaryInput(5) }));
  throwRender = true;
  outputs.push(await controller.send({ agentId: AGENT_1, input: canaryInput(6) }));
  throwRender = false;
  outputs.push(await controller.send({ agentId: AGENT_1, input: { ...canaryInput(6), requestId: "bad" } as F7SendInput }));

  for (const out of outputs) F7SendOutputSchema.parse(out);

  const combined = JSON.stringify({ outputs, warns: warn.mock.calls.map(c => c.arguments) });
  for (const canary of canaries) {
    assert.equal(combined.includes(canary), false, `leaked ${canary}`);
  }
  assert.equal(combined.includes(reqId(1)), false);
  assert.equal(combined.includes(reqId(2)), false);
});
