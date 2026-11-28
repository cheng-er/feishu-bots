// P022-B4 (role runtime): after the finish status says "permission", the request list read right
// after decides the waiting view. Unreadable pending entries count as still waiting; requests the
// plugin already recorded as answered do not. Uses the real createAgentPort over a stub daemon API.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { createAgentPort } from "../../server/paseo/agents.ts";
import { createRoleRuntime } from "../../server/runtime.ts";
import { assembleStorage } from "../../server/store/paths.ts";
import { en } from "../../shared/i18n/en.ts";
import { FakeLark, wireEvent } from "../fakes/fake-lark.ts";

const readable = id => ({ id, kind: "tool", name: "Bash", title: "echo P022", description: "echo P022" });
const unreadable = () => ({ kind: "tool", name: "Bash" });

function answered(requestId, boundAt) {
  return {
    id: "ap_seed_" + requestId.padStart(18, "0"), jobId: "seed", chatId: "private", agentId: "agent", requestId,
    kind: "tool", title: "echo P022", body: "echo P022",
    choices: [{ id: "allow", label: "Allow", reply: { behavior: "allow" } }],
    nonce: "0".repeat(31) + "1", state: "answered", chosen: "allow", note: null,
    messageId: "om_seed", attempts: 0, nextAt: boundAt, createdAt: boundAt,
  };
}

// listDelayMs holds the request-list read so the card has already turned "waiting" when it returns.
async function scenario(t, { pending, seed = [], listDelayMs = 0 }) {
  const root = await mkdtemp(join(tmpdir(), "p022-b4-role-"));
  const appId = "cli_0000000000000777";
  const ownerOpenId = "owner";
  const boundAt = "2026-01-01T00:00:00.000Z";
  const storage = assembleStorage(root, appId);
  const lark = new FakeLark();
  let finals = 0;
  let refreshes = 0;
  const port = createAgentPort({
    api: { agents: { ref: () => ({
      refresh: async () => { refreshes++; if (listDelayMs) await delay(listDelayMs); return { agent: { archivedAt: null, status: "running", pendingPermissions: pending } }; },
    }) } },
    receiptsSupported: () => true,
  }, {});
  const runtime = createRoleRuntime({
    appId, name: "fixture", description: "", origin: "import", enabled: true,
    managedBy: { appId, openId: ownerOpenId },
    target: { agentId: "agent", ownerOpenId, boundAt, cwd: root },
  }, storage, {
    home: root,
    claimApplication: async () => async () => {},
    feishuForApp: async () => lark.deps,
    connectRole: async () => ({
      connected: () => true, async close() {},
      agent: {
        receiptsSupported: async () => true,
        snapshot: async () => ({ archived: false, busy: false }),
        tail: async () => ({ epoch: "epoch", seq: 0 }),
        submitted: async () => "absent",
        send: async () => "accepted",
        finalReply: async () => {
          finals++;
          return finals === 1 ? { kind: "attention", reason: "permission" } : { kind: "pending" };
        },
        permissions: port.permissions,
        ...(port.permissionsRead ? { permissionsRead: port.permissionsRead } : {}),
      },
    }),
  });
  t.after(async () => { await runtime.dispose(); await rm(root, { recursive: true, force: true }); });
  await storage.secrets.write({ appId, appSecret: "fixture" });
  await storage.state.update(state => {
    state.f6AppId = appId;
    state.verifiedFeishuIdentity = { appId, openId: ownerOpenId, verifiedAt: boundAt };
    for (const id of seed) state.approvals.push(answered(id, boundAt));
  });
  await runtime.start();
  assert.deepEqual(await lark.emit(wireEvent({
    sender: { sender_id: { open_id: ownerOpenId }, sender_type: "user" },
    message: { message_id: "m1", chat_id: "private", chat_type: "p2p", create_time: "1767225600000",
      message_type: "text", content: '{"text":"echo P022"}' },
  })), { acked: true });
  const statusIndex = () => lark.sent.findIndex(card => card.uuid === "st:m1");
  const writes = () => {
    const i = statusIndex();
    if (i < 0) return [];
    const id = `out-${i + 1}`;
    return [lark.sent[i].card, ...lark.patched.filter(p => p.messageId === id).map(p => p.card)]
      .map(card => JSON.stringify(card).includes(en.cardWaiting) ? "waiting" : "other");
  };
  await waitFor(() => refreshes >= 1 && finals >= 2, 8000, "attention handled");
  await delay(4500);
  return { writes };
}

async function waitFor(cond, ms, label) {
  const end = Date.now() + ms;
  while (!cond() && Date.now() < end) await delay(50);
  assert.ok(cond(), label);
}

test("P022-B4-R1 role: permission already gone when the list is read does not leave the card waiting", { timeout: 20000 }, async t => {
  const f = await scenario(t, { pending: [], listDelayMs: 3000 });
  assert.ok(f.writes().length >= 1, "status card created");
  assert.equal(f.writes().at(-1), "other", "card still waiting: " + f.writes().join(" > "));
});

test("P022-B4-R2 role reverse: a still-listed readable request keeps the card waiting", { timeout: 20000 }, async t => {
  const f = await scenario(t, { pending: [readable("r1")] });
  assert.equal(f.writes().at(-1), "waiting", "card not waiting: " + f.writes().join(" > "));
});

test("P022-B4-R3 role: a pending entry without a readable id still counts as waiting", { timeout: 20000 }, async t => {
  const f = await scenario(t, { pending: [unreadable()] });
  assert.equal(f.writes().at(-1), "waiting", "card lost waiting: " + f.writes().join(" > "));
});

test("P022-B4-R4 role: an answered request next to an unreadable one still shows waiting", { timeout: 20000 }, async t => {
  const f = await scenario(t, { pending: [readable("r1"), unreadable()], seed: ["r1"] });
  assert.equal(f.writes().at(-1), "waiting", "card lost waiting: " + f.writes().join(" > "));
});

test("P022-B4-R5 role: every listed request already answered here refreshes the card off waiting", { timeout: 20000 }, async t => {
  const f = await scenario(t, { pending: [readable("r1")], seed: ["r1"], listDelayMs: 3000 });
  assert.ok(f.writes().includes("waiting"), "the card showed waiting before the list came back: " + f.writes().join(" > "));
  assert.equal(f.writes().at(-1), "other", "card still waiting: " + f.writes().join(" > "));
});
