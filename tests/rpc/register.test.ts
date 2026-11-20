import { runInNewContext } from "node:vm";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readAppSecret, writeAppSecret } from "../../server/store/secret-store.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { status } from "../../shared/contracts.ts";
import { UserFacingError } from "../../shared/errors.ts";
import { registerRpc, registerStatus } from "../../server/rpc/register.ts";

const running = { state: "running", code: null, bindings: 1, pendingJobs: 0 } as const;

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
