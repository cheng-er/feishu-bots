import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { FakeSettings } from "../fakes/fake-settings.ts";

test("F5d2-14 server entry keeps status-only cards and enables approvals", async t => {
  const temp = await mkdtemp(join(tmpdir(), "feishu-entry-guard-"));
  const previous = process.env.PASEO_HOME;
  process.env.PASEO_HOME = temp;

  const key = Symbol.for("feishu.test.entry-runtime-deps");
  const captured: Record<string, unknown>[] = [];
  Reflect.set(globalThis, key, (deps: Record<string, unknown>) => {
    captured.push(deps);
    return {
      status: () => ({ state: "stopped", code: null, bindings: 0, pendingJobs: 0 }),
      pairing: { create: async () => {}, cancel: async () => {}, list: async () => ({ bindings: [], pairings: [] }), remove: async () => {} },
      credentials: { get: async () => ({}), test: async () => ({}), save: async () => ({}), clear: async () => ({}), restart: async () => {} },
      start: async () => {},
      stop: async () => {},
      dispose: async () => {},
    };
  });

  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (specifier === "./server/runtime.ts" && context.parentURL?.includes("index.server.ts")) {
        const code = 'export const createRuntime = globalThis[Symbol.for("feishu.test.entry-runtime-deps")];';
        return { url: "data:text/javascript," + encodeURIComponent(code), shortCircuit: true };
      }
      return next(specifier, context);
    },
  });

  t.after(async () => {
    hooks.deregister();
    Reflect.deleteProperty(globalThis, key);
    if (previous === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = previous;
    await rm(temp, { recursive: true, force: true });
  });

  const { default: contribute } = await import("../../index.server.ts?entry-guard=" + Date.now());
  const cleanup = contribute({
    registerSettings: new FakeSettings().registerSettings,
    handle: () => () => {},
  } as unknown as Parameters<typeof contribute>[0]);
  await cleanup();

  assert.equal(captured.length, 1);
  assert.equal(captured[0].streaming, false);
  assert.equal(captured[0].approvals, true);
});
