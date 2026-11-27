import { runInNewContext } from "node:vm";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readAppSecret, writeAppSecret } from "../../server/store/secret-store.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { pairingCreate, pairingCancel, bindingsList, bindingsRemove, status } from "../../shared/contracts.ts";
import { UserFacingError } from "../../server/core/errors.ts";
import { registerRpc, registerPairing, registerStatus } from "../../server/rpc/register.ts";

const running = { state: "running", code: null, bindings: 1, pendingJobs: 0 } as const;

test("工具补完-状态读取反映 MCP 注入开关和未知状态", async () => {
  for (const [config, expected] of [
    [{ mcp: { enabled: true, injectIntoAgents: true } }, "enabled"],
    [{ mcp: { enabled: false, injectIntoAgents: true } }, "disabled"],
    [{ mcp: { enabled: true, injectIntoAgents: false } }, "disabled"],
    [null, "unknown"],
  ] as const) {
    const server = fakeServer();
    let reads = 0;
    const get = async () => { reads++; if (!config) throw new Error("unavailable"); return { config }; };
    // The status adapter must read again on every request, not cache startup state.
    registerStatus(server, () => running);
    const [{ callback }] = server.registrations;
    for (let i = 0; i < 2; i++) assert.equal(status.output.parse(await callback({}, { paseo: { config: { get } } })).toolInjection, expected);
    assert.equal(reads, 2);
  }
});

test("工具补完-关闭后的迟到配置读取不返回状态", async () => {
  const server = fakeServer();
  let finish!: (value: unknown) => void;
  const cleanup = registerStatus(server, () => running, () => new Promise(resolve => { finish = resolve; }));
  const result = server.registrations[0].callback({});
  cleanup();
  finish({ mcp: { enabled: true, injectIntoAgents: true } });
  assert.deepEqual(await result, { ok: false, code: "STOPPED" });
});

test("工具补完-返工1-R3 挂起配置在预算内降级且迟到结果不覆盖", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const server = fakeServer();
  const first = Promise.withResolvers<unknown>();
  let reads = 0;
  // Read 1 hangs past the budget, read 2 is disabled, read 3 is unavailable.
  const context = { paseo: { config: { get: () => {
    reads++;
    if (reads === 1) return first.promise;
    if (reads === 2) return Promise.resolve({ config: { mcp: { enabled: false, injectIntoAgents: true } } });
    return Promise.reject(new Error("unavailable"));
  } } } };
  const cleanup = registerStatus(server, () => running);
  const response = server.registrations[0].callback({}, context);
  let done = false;
  void response.then(() => { done = true; });
  t.mock.timers.tick(1499);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(done, false);
  t.mock.timers.tick(1);
  const timed = await Promise.race([response, new Promise(resolve => setImmediate(() => resolve("pending")))]);
  const degraded = { ok: true, ...running, toolInjection: "unknown" };
  assert.deepEqual(timed, degraded);
  // Settle the late read first, then compare against fresh literals: the returned object must not be
  // rewritten in place, and the late value must not leak into the next read.
  first.resolve({ config: { mcp: { enabled: true, injectIntoAgents: true } } });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(timed, degraded);
  assert.deepEqual(await response, degraded);
  const next = await server.registrations[0].callback({}, context);
  assert.deepEqual(next, { ok: true, ...running, toolInjection: "disabled" });
  // An unavailable fresh read stays unknown; no earlier or late value may stand in for it.
  const third = await server.registrations[0].callback({}, context);
  assert.deepEqual(third, degraded);
  assert.equal(reads, 3);
  cleanup();
});

test("工具补完-返工1-R3 停机立即取消挂起配置读取", async () => {
  for (const rejectLate of [false, true]) {
    const server = fakeServer();
    const pending = Promise.withResolvers<unknown>();
    const cleanup = registerStatus(server, () => running);
    const response = server.registrations[0].callback({}, { paseo: { config: { get: () => pending.promise } } });
    cleanup();
    const stopped = await Promise.race([response, new Promise(resolve => setImmediate(() => resolve("pending")))]);
    assert.deepEqual(stopped, { ok: false, code: "STOPPED" });
    if (rejectLate) pending.reject(new Error("late failure"));
    else pending.resolve({ config: { mcp: { enabled: true, injectIntoAgents: true } } });
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(stopped, { ok: false, code: "STOPPED" });
    assert.deepEqual(await response, { ok: false, code: "STOPPED" });
  }
});

function fakeServer() {
  const registrations: { contract: unknown; callback: Function }[] = [];
  return { registrations, handle(contract: unknown, callback: Function) {
    registrations.push({ contract, callback });
  } };
}

test("A9-rpc-forwards-arguments-and-maps-sync-and-async-errors", async t => {
  const server = fakeServer();
  const warn = t.mock.method(console, "warn", () => {});
  const privateText = "fake private detail";
  const context = {};
  const input = {};
  registerRpc(server, status, (received, ctx) => {
    assert.equal(received, input);
    assert.equal(ctx, context);
    return { ok: true, ...running };
  });
  registerRpc(server, status, () => { throw new UserFacingError("FEISHU_AUTH", privateText); });
  registerRpc(server, status, async () => { throw Error(privateText); });
  registerRpc(server, status, async () => { throw new UserFacingError("STOPPED", privateText); });
  const responses = [];
  for (const { contract, callback } of server.registrations) {
    assert.equal(contract, status);
    responses.push(status.output.parse(await callback(input, context)));
  }
  assert.deepEqual(responses, [
    { ok: true, ...running }, { ok: false, code: "FEISHU_AUTH" },
    { ok: false, code: "INTERNAL" }, { ok: false, code: "STOPPED" },
  ]);
  const warnings = JSON.stringify(warn.mock.calls.map(c => c.arguments));
  assert.ok(warnings.includes("INTERNAL"));
  assert.ok(!warnings.includes(privateText));
});

test("A9-register-status-synchronous-cleanup", () => {
  const server = fakeServer();
  const cleanup = registerStatus(server, () => running);
  const [{ contract, callback }] = server.registrations;
  assert.equal(contract, status);
  assert.deepEqual(callback({}), { ok: true, ...running });
  cleanup();
  assert.deepEqual(callback({}), { ok: false, code: "STOPPED" });
});

test("A5-A9-secret-store-to-rpc-corruption", async t => {
  const root = await mkdtemp(join(tmpdir(), "feishu-rpc-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const warn = t.mock.method(console, "warn", () => {});
  const value = { appId: "example", appSecret: "synthetic RPC marker" };
  await writeAppSecret(root, value);
  const server = fakeServer();
  registerRpc(server, status, async () => { await readAppSecret(root); return { ok: true, ...running }; });
  const [{ callback }] = server.registrations;
  assert.deepEqual(await callback({}), { ok: true, ...running });
  const file = join(root, "secrets", "app.json");
  await writeFile(file, value.appSecret);
  assert.deepEqual(await callback({}), { ok: false, code: "STORE_CORRUPT" });
  assert.equal(await readFile(file, "utf8"), value.appSecret);
  assert.ok(!JSON.stringify(warn.mock.calls.map(c => c.arguments)).includes(value.appSecret));
});

test("A9-foreign-thenable", async t => {
  const server = fakeServer();
  t.mock.method(console, "warn", () => {});
  registerRpc(server, status, () => runInNewContext('Promise.reject(new Error("foreign"))'));
  const [{ callback }] = server.registrations;
  assert.deepEqual(await callback({}), { ok: false, code: "INTERNAL" });
});

test("A9-internal-diagnostic-context", async t => {
  const server = fakeServer();
  const warn = t.mock.method(console, "warn", () => {});
  registerRpc(server, status, () => { throw new TypeError("private marker"); });
  registerRpc(server, status, async () => { throw "private marker"; });
  for (const { callback } of server.registrations) {
    assert.deepEqual(await callback({}), { ok: false, code: "INTERNAL" });
  }
  assert.deepEqual(warn.mock.calls.map(c => c.arguments), [
    ["[feishu-bots]", "INTERNAL", { rpc: status.name, error: "TypeError" }],
    ["[feishu-bots]", "INTERNAL", { rpc: status.name, error: "string" }],
  ]);
});

test("R4-F1-V13-four-contracts-register-validate-and-revoke", async () => {
  const server = fakeServer();
  const calls: string[] = [];
  const issued = { pairCode: "ABCD-2345", expiresAt: "2026-01-01T00:10:00.000Z" };
  const list = { bindings: [], pairings: [] };
  const cleanup = registerPairing(server, {
    async create(id) { calls.push(id); return issued; },
    async cancel(id) { calls.push(id); throw new UserFacingError("STORE_CORRUPT"); },
    list() { calls.push("list"); return list; },
    async remove(id) { calls.push(id); return { removed: true }; },
  });
  const cases = [
    [pairingCreate, { agentId: "a" }, { ok: true, ...issued }],
    [pairingCancel, { agentId: "a" }, { ok: false, code: "STORE_CORRUPT" }],
    [bindingsList, {}, { ok: true, ...list }],
    [bindingsRemove, { chatId: "c" }, { ok: true, removed: true }],
  ] as const;
  assert.equal(server.registrations.length, 4);
  for (const [contract, input, expected] of cases) {
    const registration = server.registrations.find(r => r.contract === contract)!;
    assert.ok(contract.input.safeParse(input).success);
    assert.equal(contract.input.safeParse({ ...input, extra: true }).success, false);
    assert.deepEqual(contract.output.parse(await registration.callback(input)), expected);
  }
  cleanup();
  for (const { callback } of server.registrations) assert.deepEqual(await callback({}), { ok: false, code: "STOPPED" });
  assert.deepEqual(calls, ["a", "a", "list", "c"]);
});
