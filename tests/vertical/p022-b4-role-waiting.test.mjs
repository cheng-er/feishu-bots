// P022-B4 (role runtime): the finish status said "permission", but by the time the request list
// was read it was already empty (answered elsewhere). The status card must not stay on "waiting".
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { createRoleRuntime } from "../../server/runtime.ts";
import { assembleStorage } from "../../server/store/paths.ts";
import { en } from "../../shared/i18n/en.ts";
import { FakeLark, wireEvent } from "../fakes/fake-lark.ts";

async function scenario(t, permissionsList) {
  const root = await mkdtemp(join(tmpdir(), "p022-b4-role-"));
  const appId = "cli_0000000000000777";
  const ownerOpenId = "owner";
  const boundAt = "2026-01-01T00:00:00.000Z";
  const storage = assembleStorage(root, appId);
  const lark = new FakeLark();
  let finals = 0;
  let permissionReads = 0;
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
        permissions: async () => { permissionReads++; return permissionsList(); },
      },
    }),
  });
  t.after(async () => { await runtime.dispose(); await rm(root, { recursive: true, force: true }); });
  await storage.secrets.write({ appId, appSecret: "fixture" });
  await storage.state.update(state => {
    state.f6AppId = appId;
    state.verifiedFeishuIdentity = { appId, openId: ownerOpenId, verifiedAt: boundAt };
  });
  await runtime.start();
  assert.deepEqual(await lark.emit(wireEvent({
    sender: { sender_id: { open_id: ownerOpenId }, sender_type: "user" },
    message: { message_id: "m1", chat_id: "private", chat_type: "p2p", create_time: "1767225600000",
      message_type: "text", content: '{"text":"echo P022"}' },
  })), { acked: true });
  const statusMessage = () => lark.sent.find(card => card.uuid === "st:m1");
  const shown = () => {
    const created = statusMessage();
    if (!created) return null;
    const last = [...lark.patched].reverse().find(p => p.messageId === `out-${lark.sent.indexOf(created) + 1}`);
    return JSON.stringify((last ?? created).card);
  };
  return { shown, finals: () => finals, permissionReads: () => permissionReads, storage };
}

async function waitFor(cond, ms, label) {
  const end = Date.now() + ms;
  while (!cond() && Date.now() < end) await delay(50);
  assert.ok(cond(), label);
}

test("P022-B4-R1 role: permission already gone when the list is read does not leave the card waiting", { timeout: 20000 }, async t => {
  const f = await scenario(t, () => []);
  await waitFor(() => f.permissionReads() >= 1 && f.finals() >= 2, 8000, "attention handled");
  await delay(4500);
  assert.ok(f.shown(), "status card created");
  assert.ok(!f.shown().includes(en.cardWaiting), "card still waiting: " + f.shown());
});

test("P022-B4-R2 role reverse: a still-listed request keeps the card waiting", { timeout: 20000 }, async t => {
  const f = await scenario(t, () => [{ requestId: "r1", kind: "tool", title: "echo P022", description: "echo P022",
    actions: [], questions: [], options: [] }]);
  await waitFor(() => f.permissionReads() >= 1 && f.finals() >= 2, 8000, "attention handled");
  await delay(4500);
  assert.ok(f.shown()?.includes(en.cardWaiting), "card not waiting: " + f.shown());
});
