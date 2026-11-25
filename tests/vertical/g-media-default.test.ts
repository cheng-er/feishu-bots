import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test, { type TestContext } from "node:test";
import { preferences } from "../../shared/settings.ts";
import { writeAppSecret } from "../../server/store/secret-store.ts";
import { StateStore } from "../../server/store/state-store.ts";
import { FakeClock } from "../fakes/fake-clock.ts";
import { FakeSettings } from "../fakes/fake-settings.ts";
import { wireEvent } from "../fakes/fake-lark.ts";
import {
  FakeMediaLarkHttp,
  MediaPaseo,
  PNG,
  appId,
  declaration,
  imageKey,
  installDeclaration,
  tempHome,
} from "../g/media/media-support.ts";

const boundAt = "2026-01-01T00:00:00.000Z";
const ownerOpenId = "ou_owner";

async function until(condition: () => boolean | Promise<boolean>, label: string, advance: () => void) {
  for (let index = 0; index < 400; index++) {
    if (await condition()) return;
    advance();
    await delay(10);
  }
  assert.fail(label);
}

test("G1-R1-24 the default runtime wiring keeps the host uploadFile port", async t => {
  const { home, root } = await tempHome(t);
  const clock = new FakeClock();
  const binding = { agentId: "agent-question", chatId: "oc_question", boundAt, ownerOpenId };
  const paseo = new MediaPaseo(clock, home);
  const lark = new FakeMediaLarkHttp();
  const feishu = await lark.installMedia(t);
  const settings = new FakeSettings();
  await writeAppSecret(root, { appId, appSecret: "fixture" });
  await installDeclaration(root, declaration(binding.agentId, binding.chatId, binding.boundAt));
  const seed = new StateStore({ root });
  await seed.load();
  await seed.update(state => { state.bindings = [binding]; });
  await seed.close();

  const previous = process.env.PASEO_HOME;
  process.env.PASEO_HOME = home;
  const resolve = registerHooks({
    resolve(specifier, context, next) {
      if (specifier === "./paseo/daemon.ts" && context.parentURL?.endsWith("/server/runtime.ts")) {
        const code = "export const connectLocalDaemon=(...args)=>globalThis.__g1DefaultConnect(...args);";
        return { url: "data:text/javascript," + encodeURIComponent(code), shortCircuit: true };
      }
      return next(specifier, context);
    },
  });
  const { createMediaCapabilities } = await import("../../server/media/capabilities.ts");
  const { createRuntime } = await import("../../server/runtime.ts");
  const capabilities = createMediaCapabilities(root);
  const runtime = createRuntime({
    root, preferences: settings.registerSettings(preferences), home, feishu, clock,
    statusCards: false, mediaCapabilities: capabilities,
  });
  const key = "__g1DefaultConnect";
  Reflect.set(globalThis, key, async () => ({
    api: paseo.api,
    connected: () => true,
    receiptsSupported: () => true,
    uploadFile: paseo.uploadFile,
    close: async () => {},
  }));
  t.after(async () => {
    try {
      await runtime.dispose();
    } finally {
      resolve.deregister();
      Reflect.deleteProperty(globalThis, key);
      if (previous === undefined) delete process.env.PASEO_HOME;
      else process.env.PASEO_HOME = previous;
    }
  });

  await runtime.start();
  await until(() => runtime.status().state === "running", "default runtime running", () => clock.advance(1000));
  lark.resource("om_default", imageKey, "image", { kind: "bytes", chunks: [PNG] });
  await lark.invoke(wireEvent({
    sender: { sender_id: { open_id: ownerOpenId }, sender_type: "user" },
    message: {
      message_id: "om_default", chat_id: binding.chatId, chat_type: "group", message_type: "image",
      create_time: String(Date.parse(clock.now())), content: JSON.stringify({ image_key: imageKey }),
    },
  }));
  await until(() => paseo.apiSends.length === 1, "default assembly submitted the attachment", () => clock.advance(1000));
  assert.equal(paseo.uploads.length, 1);
  assert.equal(paseo.apiSends[0].attachments[0].type, "uploaded_file");
  assert.equal(paseo.apiSends[0].attachments[0].size, PNG.byteLength);
});
