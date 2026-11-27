import { test } from "node:test";
import assert from "node:assert/strict";
import * as menu from "../../server/bots/manager-menu.ts";

test("B4-06 SDK adapter forwards create-only, signal and role event defaults", async () => {
  const adapter = (menu as any).createRegistrationAdapter;
  assert.equal(typeof adapter, "function");
  const signal = new AbortController().signal; let options: any;
  const sdk = { registerApp: async (input: any) => { options = input; return { client_id: "cli_app", client_secret: "secret" }; } };
  const callback = async () => {};
  const register = adapter(sdk, signal);
  assert.equal((await register({ source: "feishu-bots", createOnly: true, appPreset: { name: "B4", desc: "" }, onQRCodeReady: callback })).client_id, "cli_app");
  assert.equal(options.signal, signal); assert.equal(options.createOnly, true); assert.equal(options.onQRCodeReady, callback);
  assert.ok(options.addons.events.items.tenant.includes("im.message.receive_v1"));
  assert.ok(options.addons.callbacks.items.includes("card.action.trigger"));
  assert.equal(options.addons.events.items.tenant.includes("application.bot.menu_v6"), false);
});

test("X2-01 registration requests the six role tenant scopes", async () => {
  let observed: any;
  const sdk = { registerApp: async (input: any) => { observed = input; return {client_id:"cli_test",client_secret:"fixture"}; } };
  const adapter = (menu as any).createRegistrationAdapter(sdk, new AbortController().signal);
  await adapter({source:"feishu-bots",createOnly:true,appPreset:{name:"test",desc:""},onQRCodeReady:async()=>{}});
  assert.deepEqual(observed.addons.scopes?.tenant, ["im:message.group_msg", "im:message.p2p_msg:readonly", "im:message:send_as_bot", "im:chat:readonly", "im:resource", "im:chat:create"]);
});
