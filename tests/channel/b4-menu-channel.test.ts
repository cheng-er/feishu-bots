import assert from "node:assert/strict";
import { test } from "node:test";
import { FeishuChannel } from "../../server/channel/feishu/feishu-channel.ts";
import { FakeLark, wireEvent } from "../fakes/fake-lark.ts";

test("B4-02 menu delivers operator and key only for the expected app and active session", async t => {
  const fake = new FakeLark();
  const channel = new FeishuChannel({ appId: "cli_0000000000000001", appSecret: "test" }, fake.deps);
  t.after(() => channel.stop());
  const events: unknown[] = [];
  await (channel.start as any)(async () => {}, undefined, undefined, undefined, "cli_0000000000000001", async (event: unknown) => { events.push(event); });
  const body = { event_key: "new_bot", operator: { operator_id: { open_id: "owner" } } };
  const event = wireEvent(body, "application.bot.menu_v6");
  await fake.invoke({ ...event, header: { ...event.header, app_id: "cli_0000000000000002" } });
  await fake.invoke({ ...event, header: { ...event.header, app_id: "cli_0000000000000001" } });
  await fake.invoke(wireEvent({ event_key: "new_bot", operator: {} }, "application.bot.menu_v6"));
  assert.deepEqual(events, [{ eventKey: "new_bot", operatorOpenId: "owner" }]);
});

test("B4-13 manager app guard rejects wrong-app setup actions but preserves legacy callbacks", async t => {
  const fake = new FakeLark();
  const channel = new FeishuChannel({ appId: "cli_0000000000000001", appSecret: "test" }, fake.deps);
  t.after(() => channel.stop());
  const seen: unknown[] = [];
  await (channel.start as any)(async () => {}, undefined, undefined, async (action: any) => { seen.push(action.value); return {}; }, undefined, async () => {}, "cli_0000000000000001");
  const action = (await import("../fakes/fake-lark.ts")).wireCardAction;
  const wrong = action({ action: "new_bot_submit" }); (wrong.header as any).app_id = "cli_0000000000000002";
  await fake.invoke(wrong);
  const legacy = action({ oldApproval: true }); (legacy.header as any).app_id = "cli_0000000000000002";
  await fake.invoke(legacy);
  assert.deepEqual(seen, [{ oldApproval: true }]);
});
