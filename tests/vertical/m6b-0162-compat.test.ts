import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import * as plugin from "@getpaseo/plugin";
import { defineAgentTool } from "@getpaseo/plugin/server";
import { build } from "esbuild";
import * as zod from "zod";
import { registerStatus } from "../../server/rpc/register.ts";
import { createAgentPort } from "../../server/paseo/agents.ts";
import { createBotCoordinator } from "../../server/bots/coordinator.ts";
import { createRuntime } from "../../server/runtime.ts";
import { assembleStorage } from "../../server/store/paths.ts";
import { status } from "../../shared/contracts.ts";
import { PluginStateSchema } from "../../shared/state.ts";
import { FakeClock } from "../fakes/fake-clock.ts";
import { FakeLark } from "../fakes/fake-lark.ts";
import { FakePaseo } from "../fakes/fake-paseo.ts";
import { FakeSettings } from "../fakes/fake-settings.ts";

const running = { state: "running", code: null, bindings: 1, pendingJobs: 0 } as const;

async function bundleServerEntry() {
  const result = await build({
    entryPoints: [fileURLToPath(new URL("../../index.server.ts", import.meta.url))],
    bundle: true,
    format: "cjs",
    platform: "node",
    target: "node20",
    jsx: "automatic",
    loader: { ".svg": "text" },
    external: ["@getpaseo/plugin", "@getpaseo/plugin/*", "zod"],
    write: false,
  });
  const hostRequire = createRequire(join(tmpdir(), "paseo-host", "bundle-evaluator.js"));
  const factory = globalThis.eval(`(function(require) {
    const module = { exports: {} };
    const exports = module.exports;
    ${result.outputFiles[0].text}
    return module.exports;
  })`);
  return factory((name: string) => {
    if (name === "@getpaseo/plugin") return plugin;
    if (name === "@getpaseo/plugin/server") return { defineAgentTool };
    if (name === "zod") return zod;
    return hostRequire(name);
  }) as { default: (server: unknown) => () => Promise<void> };
}

test("M6b-01 status RPC degrades to toolInjection unknown when host lacks api.config.get", async () => {
  for (const paseo of [
    {},
    { config: {} },
    { config: { get: async () => ({ config: {} }) } },
    { config: { get: async () => { throw new Error("unsupported"); } } },
  ]) {
    const registrations: { callback: Function }[] = [];
    const cleanup = registerStatus(
      { handle(_c: unknown, cb: Function) { registrations.push({ callback: cb }); } },
      () => running,
    );
    const result = status.output.parse(await registrations[0].callback({}, { paseo }));
    assert.deepEqual(result, { ok: true, ...running, toolInjection: "unknown" });
    cleanup();
  }
});

test("M6b-02 bundled server degrades gracefully when addHook or startup config.get is unavailable", async t => {
  const temp = await mkdtemp(join(tmpdir(), "m6b-bundle-"));
  const previous = process.env.PASEO_HOME;
  process.env.PASEO_HOME = temp;
  t.after(async () => {
    if (previous === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = previous;
    await rm(temp, { recursive: true, force: true });
  });

  const entry = await bundleServerEntry();
  const warnings: unknown[] = [];
  t.mock.method(console, "warn", (...args: unknown[]) => { warnings.push(args); });

  const handlers = new Map<string, Function>();
  const cleanup = entry.default({
    registerSettings: new FakeSettings().registerSettings,
    addHook() { throw new Error("addHook unsupported"); },
    handle(contract: { name: string }, handler: Function) { handlers.set(contract.name, handler); },
  });
  try {
    assert.ok(handlers.has("status"));
    const res = await handlers.get("status")!({}, { paseo: {} });
    assert.equal(res.ok, true);
    assert.equal(res.toolInjection, "unknown");
    assert.ok(warnings.some(line => JSON.stringify(line).includes("f7.register")));
  } finally {
    await cleanup();
  }
});

test("M6b-03 AgentPort falls back when timeline.subscribe, before.hasOlder, and respondAndWait are absent", async () => {
  const refetchCalls: unknown[] = [];
  const permissionCalls: unknown[] = [];
  const targetEntry = {
    seqStart: 1, seqEnd: 1, turnId: "t1",
    item: { type: "user_message", text: "hi", messageId: "req-1" },
  };
  const port = createAgentPort({
    receiptsSupported: () => false,
    api: {
      agents: {
        ref: () => ({
          timeline: {
            async refetch(opts: { direction?: string; cursor?: { seq: number } }) {
              refetchCalls.push(opts);
              if (opts.direction === "before") {
                return { epoch: "e1", gap: false, reset: false, staleCursor: false, entries: [] };
              }
              return {
                epoch: "e1", gap: false, reset: false, staleCursor: false,
                hasNewer: false, endCursor: null, entries: [targetEntry],
              };
            },
          },
          async respondToPermission(opts: unknown) { permissionCalls.push(opts); },
        }),
      },
    } as never,
  });

  assert.equal(await port.receiptsSupported(), false);
  const sub = await port.observeTurn!("a1", { epoch: "e1", seq: 0 }, "req-1", false, () => {}, new AbortController().signal, () => {});
  assert.equal(sub, undefined);

  const origin = await port.turnOrigin!("a1", { epoch: "e1", seq: 0 }, "req-1");
  assert.deepEqual(origin, { kind: "ours", turnId: "t1" });
  assert.ok(refetchCalls.some((c: any) => c.direction === "before"));

  const perm = await port.respondPermission("a1", "p1", { behavior: "allow" } as never);
  assert.deepEqual(perm, { kind: "uncertain" });
  assert.equal(permissionCalls.length, 1);
});

test("M6b-04 v2 catalog and role state survive simulated rollback and re-upgrade without breaking v1 state", async t => {
  const root = await mkdtemp(join(tmpdir(), "m6b-compat-state-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const legacyAppId = "cli_000000000000b601";
  const roleAppId = "cli_000000000000b602";
  const now = "2026-11-26T00:00:00.000Z";

  const seed = assembleStorage(root);
  await seed.secrets.write({ appId: legacyAppId, appSecret: "fixture" });
  await seed.state.update(draft => {
    draft.f6AppId = legacyAppId;
    draft.verifiedFeishuIdentity = { appId: legacyAppId, openId: "ou_legacy_owner", verifiedAt: now };
    draft.bindings.push({ chatId: "oc_legacy", agentId: "agent-legacy", ownerOpenId: "ou_legacy_owner", boundAt: now });
  });
  await seed.close();

  // Add v2 catalog + role storage (as created under feat/multi-bot).
  const roleStorage = assembleStorage(root, roleAppId);
  await roleStorage.secrets.write({ appId: roleAppId, appSecret: "fixture" });
  await roleStorage.state.update(draft => {
    draft.bindings.push({ chatId: "oc_role", agentId: "agent-role", ownerOpenId: "ou_role_owner", boundAt: now });
    draft.roleSessions = [{ chatId: "oc_role", generation: "gen-1", active: true }];
  });
  await roleStorage.close();
  await writeFile(join(root, "bots.v2.json"), JSON.stringify({
    version: 2,
    legacy: { layout: "root" },
    apps: {
      [roleAppId]: {
        appId: roleAppId, name: "Role Compat", description: "", origin: "register",
        managedBy: { appId: legacyAppId, openId: "ou_legacy_owner" }, enabled: false,
        target: { agentId: "agent-role", cwd: root, ownerOpenId: "ou_role_owner", boundAt: now },
      },
    },
  }));

  // Simulate rollback: root state.json remains strictly v1-parseable without unionId.
  const rootState = PluginStateSchema.parse(JSON.parse(await readFile(join(root, "state.json"), "utf8")));
  assert.equal(rootState.bindings[0].chatId, "oc_legacy");
  assert.equal("unionId" in (rootState.verifiedFeishuIdentity ?? {}), false);

  // Re-upgrade: coordinator reads both v1 legacy binding and disabled v2 role record.
  const bots = createBotCoordinator({
    root, home: root,
    feishu: new FakeLark().deps,
    feishuForApp: async () => new FakeLark().deps,
    claimApplication: async () => async () => {},
    connect: async () => new FakePaseo(new FakeClock()),
    statusCards: false,
  }, createRuntime);
  await bots.start();
  try {
    assert.equal((await bots.legacy.pairing.list()).bindings[0].chatId, "oc_legacy");
    const rows = await (await bots.management()).listLocal();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].appId, roleAppId);
    assert.equal(rows[0].status, "disabled");
  } finally {
    await bots.dispose();
  }
});
