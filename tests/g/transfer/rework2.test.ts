import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { messages } from "../../../server/i18n.ts";
import { createAgentPort } from "../../../server/paseo/agents.ts";
import { createTransferController } from "../../../server/transfer/controller.ts";
import type { PluginState } from "../../../shared/state.ts";
import { PluginStateSchema } from "../../../shared/state.ts";
import {
  APP, ASSISTANT, FakeCards, FakeTransferPort, MemoryStore, QUESTION, REQUEST_ID, declaration, ready,
} from "./fakes.ts";

const owner = { ...QUESTION, ownerOpenId: "ou_rework2_owner" };
const input = { requestId: REQUEST_ID, routeId: "to-assistant", text: "返工二正文" };
const sha256 = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");

function rig(options: { store?: MemoryStore; agent?: FakeTransferPort | ReturnType<typeof adapter>["port"] } = {}) {
  let session = ready([owner, ASSISTANT]);
  let config = declaration;
  const store = options.store ?? new MemoryStore();
  const agent = options.agent ?? new FakeTransferPort();
  const cards = new FakeCards();
  const controller = createTransferController({
    store,
    readSession: () => session,
    getDeclaration: () => config,
    agent,
    sendCard: (chatId, card, uuid, signal, beforePost) => cards.send(chatId, card, uuid, signal, beforePost),
    texts: () => messages("zh-CN"),
    sha256,
  });
  const execute = (fields: Partial<typeof input> = {}) =>
    controller.execute({ agentId: QUESTION.agentId, input: { ...input, ...fields } });
  return {
    store, agent, cards, execute,
    session: (value: ReturnType<typeof ready>) => { session = value; },
    config: (value: typeof declaration) => { config = value; },
  };
}

function adapter(hooks: {
  send?: (id: string, body: string, options: Record<string, unknown>) => Promise<unknown> | unknown;
} = {}) {
  const calls = { send: [] as { id: string; body: string; options: Record<string, unknown> }[] };
  const port = createAgentPort({
    receiptsSupported: () => true,
    api: {
      agents: {
        ref: (id: string) => ({
          refresh: async () => ({ agent: { id, status: "idle" } }),
          send: async (body: string, options: Record<string, unknown>) => {
            calls.send.push({ id, body, options });
            return hooks.send ? await hooks.send(id, body, options) : undefined;
          },
        }),
      },
    } as never,
  });
  return { calls, port };
}

async function loadDaemonClient(): Promise<{
  DaemonClient: { prototype: { sendAgentMessage: unknown; sendRequest: unknown } };
}> {
  return import(new URL("../../../node_modules/@getpaseo/client/dist/daemon-client.js", import.meta.url).href);
}

// Mirrors the locked client's accepted=false path: the SDK throws the server error
// (or its default) from `DaemonClient.prototype.sendAgentMessage`.
function daemonRefusal(method: unknown, error: string | null) {
  return (_id: string, body: string, options: Record<string, unknown>) => (method as (
    this: unknown, id: string, text: string, opts: Record<string, unknown>,
  ) => Promise<unknown>).call({
    lastServerInfoMessage: { features: { agentMessageProvenance: true } },
    createRequestId: () => "sdk-request-probe",
    sendRequest: async ({ requestId, select, message }: {
      requestId: string;
      select: (value: unknown) => unknown;
      message: { type: string };
    }) => {
      assert.equal(message.type, "send_agent_message_request");
      return select({
        type: "send_agent_message_response",
        payload: { requestId, agentId: _id, accepted: false, error },
      });
    },
  }, _id, body, options);
}

test("G3-R5d a named accepted=false refusal is rejected and its reason is persisted", async () => {
  const { DaemonClient } = await loadDaemonClient();
  const remote = adapter({ send: daemonRefusal(DaemonClient.prototype.sendAgentMessage, "agent_archived") });
  const f = rig({ agent: remote.port });
  const outcome = await f.execute();
  assert.deepEqual(outcome.result, { status: "rejected", code: "INTERNAL", retryAfterMs: null });
  assert.equal(outcome.text, "转交失败");
  assert.equal(remote.calls.send.length, 1);
  const row = (f.store.get().gTransferRequests ?? [])[0];
  assert.equal(row.state.status, "rejected");
  assert.equal(row.refusal, "agent_archived");
  const replay = await rig({ store: f.store, agent: remote.port }).execute();
  assert.deepEqual(replay, outcome);
  assert.equal(remote.calls.send.length, 1);
});

test("G3-R5e a default accepted=false refusal keeps the first failure copy on replay", async () => {
  const { DaemonClient } = await loadDaemonClient();
  const remote = adapter({ send: daemonRefusal(DaemonClient.prototype.sendAgentMessage, null) });
  const f = rig({ agent: remote.port });
  const refused = await f.execute();
  assert.equal(refused.text, messages("zh-CN").transferFailed);
  const row = (f.store.get().gTransferRequests ?? [])[0];
  assert.equal(row.refusal, "sendAgentMessage rejected");
  const replay = await rig({ store: f.store, agent: remote.port }).execute();
  assert.equal(remote.calls.send.length, 1);
  assert.deepEqual(replay, refused);
});

test("G3-R5f a definite refusal is not retried after a restart and keeps its reason", async () => {
  const remote = adapter({ send: () => { throw Error("agent_archived"); } });
  const f = rig({ agent: remote.port });
  const first = await f.execute();
  assert.deepEqual(first.result, { status: "rejected", code: "INTERNAL", retryAfterMs: null });
  const restarted = rig({ store: f.store, agent: remote.port });
  const replay = await restarted.execute();
  assert.deepEqual(replay, first);
  assert.equal(remote.calls.send.length, 1);
  assert.equal((f.store.get().gTransferRequests ?? [])[0]?.refusal, "agent_archived");
});

test("G3-R5 T01 an explanatory refusal stays uncertain when the SDK drops its response", async () => {
  const { DaemonClient } = await loadDaemonClient();
  const reason = "Target agent is archived.";
  const remote = adapter({ send: daemonRefusal(DaemonClient.prototype.sendAgentMessage, reason) });
  const f = rig({ agent: remote.port });
  const first = await f.execute();
  const row = f.store.get().gTransferRequests![0];
  assert.equal(first.result.status, "uncertain");
  assert.equal(row.state.status, "uncertain");
  assert.equal(row.refusal, undefined);
  assert.deepEqual(await rig({ store: f.store, agent: remote.port }).execute(), first);
  assert.equal(remote.calls.send.length, 1);
});

test("G3-R5 T02 a transport timeout with no response stays uncertain on replay", async () => {
  const { DaemonClient } = await loadDaemonClient();
  let attempts = 0;
  const sdk = {
    lastServerInfoMessage: { features: { agentMessageProvenance: true } },
    createRequestId: () => "sdk-transport-probe",
    owned: { prepareRequest: (message: unknown) => ({ message, finish: async () => {} }) },
    waitForWithCancel: () => ({ promise: new Promise(() => {}), cancel: () => {} }),
    sendSessionMessageOrThrow: async () => {
      attempts++;
      throw new Error("timeout");
    },
    sendRequest: DaemonClient.prototype.sendRequest,
  };
  const sendAgentMessage = DaemonClient.prototype.sendAgentMessage as (
    this: typeof sdk, id: string, text: string, options: Record<string, unknown>,
  ) => Promise<unknown>;
  const remote = adapter({ send: (id, text, options) => sendAgentMessage.call(sdk, id, text, options) });
  const f = rig({ agent: remote.port });
  const first = await f.execute();
  const row = f.store.get().gTransferRequests![0];
  assert.equal(first.result.status, "uncertain");
  assert.equal(row.state.status, "uncertain");
  assert.equal(row.refusal, undefined);
  assert.deepEqual(await rig({ store: f.store, agent: remote.port }).execute(), first);
  assert.equal(attempts, 1);
  assert.equal(remote.calls.send.length, 1);
});

test("G3-R5 T04 a host response with an unknown submission outcome stays uncertain on replay", async () => {
  const { DaemonClient } = await loadDaemonClient();
  const remote = adapter({
    send: daemonRefusal(DaemonClient.prototype.sendAgentMessage, "agent_request_outcome_unknown"),
  });
  const f = rig({ agent: remote.port });
  const first = await f.execute();
  const row = f.store.get().gTransferRequests![0];
  assert.equal(first.result.status, "uncertain");
  assert.equal(row.state.status, "uncertain");
  assert.equal(row.refusal, undefined);
  assert.deepEqual(await rig({ store: f.store, agent: remote.port }).execute(), first);
  assert.equal(remote.calls.send.length, 1);
});

test("G3-R9c a legacy confirmed row without target replays with a generic confirmation", async () => {
  const first = rig();
  await first.execute();
  const legacy = first.store.get();
  delete legacy.gTransferRequests![0].target;
  const parsed: PluginState = PluginStateSchema.parse(legacy);
  const replay = rig({ store: new MemoryStore(parsed), agent: first.agent });
  const updated = structuredClone(declaration);
  Object.assign(updated.roleSlots.find(slot => slot.slotId === "assistant")!, {
    agentId: "agent-assistant-new", displayName: "新助理",
  });
  replay.config(updated);
  const outcome = await replay.execute();
  assert.equal(first.agent.sends.length, 1);
  assert.deepEqual(outcome.result, { status: "confirmed" });
  assert.equal(outcome.text, messages("zh-CN").transferConfirmed);
  assert.ok(!outcome.text.includes("新助理"));
});

test("G3-R9d a frozen record still names its original target after a rename", async () => {
  const first = rig();
  const sent = await first.execute();
  assert.equal(sent.text, "已转给 助理");
  const replay = rig({ store: first.store, agent: first.agent });
  const updated = structuredClone(declaration);
  Object.assign(updated.roleSlots.find(slot => slot.slotId === "assistant")!, {
    agentId: "agent-assistant-new", displayName: "新助理",
  });
  replay.config(updated);
  const outcome = await replay.execute();
  assert.equal(outcome.text, sent.text);
  assert.equal(first.agent.sends.length, 1);
});
