import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import test from "node:test";
import { createRoleRuntime } from "../../server/runtime.ts";
import { assembleStorage } from "../../server/store/paths.ts";
import { FakeLark, wireEvent } from "../fakes/fake-lark.ts";

test("M2b-返工1 a busy role agent is checked before reading a dispatch cursor", { timeout: 8000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), "m2b-role-busy-"));
  const appId = "cli_0000000000000555";
  const ownerOpenId = "owner";
  const boundAt = "2026-01-01T00:00:00.000Z";
  const storage = assembleStorage(root, appId);
  const lark = new FakeLark();
  let busy = false;
  const checkedBusy = Promise.withResolvers();
  const sent = Promise.withResolvers();
  let cursorReads = 0;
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
        snapshot: async () => {
          if (busy) checkedBusy.resolve();
          return { archived: false, busy };
        },
        tail: async () => {
          cursorReads++;
          return { epoch: "epoch", seq: 0 };
        },
        submitted: async () => "absent",
        send: async (...args) => { sent.resolve(args); return "accepted"; },
        finalReply: async () => ({ kind: "reply", text: "answer" }),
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

  busy = true;
  const event = wireEvent({
    sender: { sender_id: { open_id: ownerOpenId }, sender_type: "user" },
    message: { message_id: "pending", chat_id: "private", chat_type: "p2p", create_time: "1767225600000",
      message_type: "text", content: '{"text":"prompt"}' },
  });
  assert.deepEqual(await lark.emit(event), { acked: true });
  await checkedBusy.promise;
  await setImmediate();
  assert.equal(cursorReads, 0, "cursor must wait for the busy agent");
  assert.equal(storage.state.get().jobs[0].dispatch, "pending");

  busy = false;
  const [agentId, , , , , behavior] = await sent.promise;
  assert.equal(agentId, "agent");
  assert.equal(behavior, "queue");
  assert.equal(cursorReads, 1);
});
