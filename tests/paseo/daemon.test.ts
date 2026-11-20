import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";

test("D0-discovery-local-only-credential-rotation-receipts-cleanup", async t => {
  const home = await mkdtemp(join(tmpdir(), "feishu-daemon-"));
  const previous = process.env.PASEO_HOME;
  process.env.PASEO_HOME = home;
  t.after(async () => {
    if (previous === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = previous;
    await rm(home, { recursive:true, force:true });
  });
  let config, target, closes = 0, disposals = 0, supported = true;
  const key = Symbol.for("feishu.test.public-client");
  globalThis[key] = {
    createHostClient(address, options) {
      target = address;
      config = options;
      return { connect: async () => {}, close: async () => { closes++; },
        getLastServerInfoMessage: () => ({features:{agentRequestReceipts:supported}}) };
    },
    createPaseoApi: () => ({dispose: async () => { disposals++; }}),
  };
  const hooks = registerHooks({ resolve(name, context, next) {
    if (name !== "@getpaseo/client" && name !== "@getpaseo/client/node") return next(name,context);
    const code = 'export const {createPaseoApi,createHostClient}=globalThis[Symbol.for("feishu.test.public-client")]';
    return {url:"data:text/javascript,"+encodeURIComponent(code),shortCircuit:true};
  }});
  t.after(() => { hooks.deregister(); delete globalThis[key]; });
  const { connectLocalDaemon } = await import("../../server/paseo/daemon.ts");
  const lock = join(home,"paseo.pid"), secret = join(home,"local-credential");
  const token = "x".repeat(43);
  await writeFile(secret, token);
  for (const [listen, expected] of [
    ["pipe://\\\\.\\pipe\\paseo","pipe://\\\\.\\pipe\\paseo"],["\\\\.\\pipe\\paseo","pipe://\\\\.\\pipe\\paseo"],
    ["unix:///tmp/paseo","unix:///tmp/paseo"],["/tmp/paseo","unix:///tmp/paseo"],
    ["0.0.0.0:12","tcp://127.0.0.1:12"],["tcp://[::]:50","tcp://[::1]:50"],
  ]) {
    await writeFile(lock,JSON.stringify({pid:2,listen}));
    const conn = await connectLocalDaemon(home,{connectTimeoutMs:42});
    assert.equal(target,expected);
    assert.equal(config.connectTimeoutMs,42);
    assert.equal(config.reconnect.enabled,true);
    assert.ok(await config.localCredential() === token);
    supported = !supported;
    assert.equal(conn.receiptsSupported(),supported);
    await conn.close();
  }
  assert.equal(closes,6); assert.equal(disposals,6);
  await writeFile(lock,JSON.stringify({pid:3,listen:"localhost:42"}));
  await assert.rejects(config.localCredential(), {message:"PASEO_UNAVAILABLE"});
  for (const listen of ["example.com:80","127.0.0.1:99999","pipe://\\\\remote\\pipe\\p","//remote/p"]) {
    await writeFile(lock,JSON.stringify({pid:1,listen}));
    await assert.rejects(connectLocalDaemon(home),{message:"PASEO_UNAVAILABLE"});
  }
  await writeFile(lock,JSON.stringify({pid:1,listen:"localhost:42"}));
  await writeFile(secret,"synthetic malformed credential");
  await assert.rejects(connectLocalDaemon(home), {message:"PASEO_UNAVAILABLE"});
  assert.equal(await readFile(secret,"utf8"),"synthetic malformed credential");
});
