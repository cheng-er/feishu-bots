import { FakeSettings } from "./fakes/fake-settings.ts";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { setImmediate as tick } from "node:timers/promises";
import { FakePaseo } from "./fakes/fake-paseo.ts";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import * as plugin from "@getpaseo/plugin";
import { defineAgentTool } from "@getpaseo/plugin/server";
import * as zod from "zod";
import { build } from "esbuild";

async function bundleEntry(probeLoader) {
  // Paseo 0.16.2 compiler-build.js:210-212,294-319. The test entry exposes
  // the loader alongside the unchanged server contribution in the same bundle.
  const result = await build({
    ...(probeLoader ? { stdin: {
      contents: 'export { default } from "./index.server.ts"; export { loadLark } from "./server/channel/feishu/runtime-loader.ts";',
      resolveDir: fileURLToPath(new URL("../", import.meta.url)),
    } } : { entryPoints: [fileURLToPath(new URL("../index.server.ts", import.meta.url))] }),
    bundle: true,
    format: "cjs",
    platform: "node",
    target: "node20",
    jsx: "automatic",
    loader: { ".svg": "text" },
    external: ["@getpaseo/plugin", "@getpaseo/plugin/*", "zod"],
    write: false,
  });
  // bundle-evaluator.js:9-28,30-40. The host supplies its public modules
  // directly and resolves all other requests relative to its own location.
  const hostRequire = createRequire(join(tmpdir(), "paseo-host", "bundle-evaluator.js"));
  const factory = globalThis.eval(`(function(require) {
    const module = { exports: {} };
    const exports = module.exports;
    ${result.outputFiles[0].text}
    return module.exports;
  })`);
  const probes = [];
  const entry = factory(name => {
    if (name === "@getpaseo/plugin") return plugin;
    if (name === "@getpaseo/plugin/server") return { defineAgentTool };
    if (name === "zod") return zod;
    if (name === "fs" || name === "node:fs") {
      const fs = hostRequire(name);
      return { ...fs, readFileSync(path, ...args) {
        if (typeof path === "string" && path.endsWith("package.json")) probes.push(path);
        return fs.readFileSync(path, ...args);
      } };
    }
    assert.notEqual(name, "@larksuiteoapi/node-sdk", "The host does not supply Lark");
    return hostRequire(name);
  });
  return { entry, probes };
}
async function isolate(t) {
  const temp = await mkdtemp(join(tmpdir(), "feishu-host-"));
  const previous = process.env.PASEO_HOME;
  process.env.PASEO_HOME = temp;
  t.after(async () => {
    if (previous === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = previous;
    await rm(temp,{recursive:true,force:true});
  });
}
function registerHooks(hooks) {
  return (name, handler) => {
    hooks.set(name, handler);
    return () => { hooks.delete(name); };
  };
}

test("C6-C1-host-bundle-contribute-load-and-construct", async t => {
  await isolate(t);
  const { entry, probes } = await bundleEntry(true);
  let registered = false;
  const cleanup = entry.default({
    registerSettings: new FakeSettings().registerSettings,
    addHook: registerHooks(new Map()),
    handle() { registered = true; },
  });
  assert.equal(registered, true);
  try {
    assert.equal("__dirname" in globalThis, false);
    const lark = await entry.loadLark();
    assert.equal("__dirname" in globalThis, false);
    assert.ok(new lark.Client({ appId: "test", appSecret: "test", loggerLevel: lark.LoggerLevel.error }));
    await t.test("C1-G4-sdk-version-probes-unusable-absolute-paths", () => {
      assert.equal(probes.length, 2);
      for (const path of probes) {
        assert.ok(isAbsolute(path));
        assert.ok(path.includes("feishu-bots\0"));
      }
    });
  } finally {
    await cleanup();
  }
});

test("F2-A-V1-A9-D6-R4-host-default-status-pairing-cleanup", async t => {
  await isolate(t);
  const { entry } = await bundleEntry(false);
  assert.deepEqual(Object.keys(entry), ["default"]);
  const { api } = new FakePaseo();
  let status;
  const handlers = new Map();
  const hooks = new Map();
  const start = performance.now();
  const cleanup = entry.default({ registerSettings: new FakeSettings().registerSettings, paseo: api, addHook: registerHooks(hooks), handle(contract, handler) {
    handlers.set(contract.name, handler);
    if (contract.name === "status") status = async () => contract.output.parse(await handler({}, { paseo: api }));
  } });
  try {
    assert.deepEqual([...hooks.keys()], ["agent.open.before"]);
    while ((await status()).state === "starting" && performance.now()-start < 2000) await tick();
    assert.deepEqual(await status(), {ok:true,state:"not_configured",code:null,bindings:0,pendingJobs:0,toolInjection:"unknown"});
  } finally { await cleanup(); }
  assert.equal(hooks.size, 0);
  assert.deepEqual([...handlers.keys()].sort(), ["agents.list", "bindings.list", "bindings.remove", "bots.disable", "bots.list", "connection.restart", "credentials.clear", "credentials.get", "credentials.save", "credentials.test", "f6.abandon", "f6.create", "f6.get", "f6.identity.start", "f6.retry", "pairing.cancel", "pairing.create", "status"]);
  for (const handler of handlers.values()) assert.deepEqual(await handler({}, {}), { ok: false, code: "STOPPED" });
  assert.ok(performance.now()-start < 2000);
});

test("F2-B-1-B2-B6-B8-B11-client-contributions-and-preferences", async () => {
  const { outputFiles } = await build({ stdin: { contents: 'export { default } from "./index.client.tsx"; export { Preferences } from "./client/Preferences.tsx";',
    resolveDir: fileURLToPath(new URL("../", import.meta.url)) }, bundle: true, format: "cjs", jsx: "automatic", platform: "browser",
    external: ["@getpaseo/plugin", "@getpaseo/plugin/*", "react", "react/*", "react-native", "zod"], write: false });
  const require = createRequire(import.meta.url), calls = [];
  let settings;
  const modules = { "@getpaseo/plugin": plugin, zod, "react-native": {}, "@getpaseo/plugin/client/ui": {
    SettingsSelect: "select", Loading: "loading", SettingsAction: "action", SettingsCard: "card", SettingsSection: "section",
  }, "@getpaseo/plugin/client": { defineTranslations: ({resources}) => ({message: key => resources.en[key]}),
    useTranslation: () => ({ t: key => key }), useSettings: () => settings } };
  const entry = Function("require", "const module={exports:{}};" + outputFiles[0].text + "; return module.exports;")(name => modules[name] ?? require(name));
  let screen, command;
  const dispose = entry.default({ addSettingsScreen: value => { screen = value; return () => calls.push("screen"); },
    addCommandCenterItem: value => { command = value; return () => calls.push("command"); } });
  assert.equal(screen.icon, "MessagesSquare"); assert.equal(screen.id, "settings"); assert.equal(screen.title, "Feishu Bots");
  assert.equal(command.context, "global"); command.onSelect({ openSettings: id => calls.push(id) });
  await dispose(); assert.deepEqual(calls, ["settings", "command", "screen"]);
  const prefs = () => entry.Preferences({ refresh: () => calls.push("refresh") }).props.children.props.children;
  settings = { status: "loading" }; assert.equal(prefs().type, "loading");
  settings = { status: "error", error: "sensitive", reload: () => calls.push("reload") };
  assert.equal(prefs().props.label, "loadPrefs"); prefs().props.onPress();
  settings = { status: "invalid", reset: async () => { calls.push("reset"); return true; } };
  assert.equal(prefs().props.actionLabel, "reset"); prefs().props.onPress(); await tick();
  settings = { status: "ready", values: { locale: "en" }, revision: "observed", saveError: "private upstream detail",
    save: async (...args) => { calls.push(args); return true; } };
  assert.equal(prefs().props.error, "savePrefs"); prefs().props.onValueChange("zh-CN"); await tick();
  assert.deepEqual(calls.slice(3), ["reload", "reset", "refresh", [{locale: "zh-CN"}, "observed"], "refresh"]);
});
