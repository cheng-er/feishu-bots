import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { setImmediate as tick, setTimeout as delay } from "node:timers/promises";
import { FeishuChannel } from "../../server/channel/feishu/feishu-channel.ts";
import { loadLark } from "../../server/channel/feishu/runtime-loader.ts";
import { createRuntime } from "../../server/runtime.ts";
import { writeAppSecret } from "../../server/store/secret-store.ts";
import { FakePaseo } from "../fakes/fake-paseo.ts";
import { FakeClock } from "../fakes/fake-clock.ts";
import { FakeLark } from "../fakes/fake-lark.ts";

async function fixture(t, { appId = "cli_00000000000000aB", autoReady = false } = {}) {
  const root = await mkdtemp(join(tmpdir(), "feishu-connection-"));
  await writeAppSecret(root, {appId, appSecret:"fixture"});
  const clock = new FakeClock(), lark = new FakeLark(), paseo = new FakePaseo(clock);
  lark.autoReady = autoReady;
  const deps = {...lark.deps, reconnectDelaysMs:[10]};
  const listeners = [], signals = [];
  const runtime = createRuntime({root, home:root, clock, connect:async () => paseo,
    channel:cred => {
      const channel = new FeishuChannel(cred, deps);
      const start = channel.start.bind(channel);
      channel.start = (message, membership, listener) => {
        listeners.push(listener);
        return start(message, membership, signal => { signals.push(signal); listener(signal); });
      };
      return channel;
    }, feishu:deps});
  t.after(async () => { await runtime.dispose(); await rm(root, {recursive:true, force:true}); });
  function status(state, code = null) {
    assert.deepEqual(runtime.status(), {state, code, pendingJobs:0, bindings:0});
  }
  return {clock,lark,paseo,runtime,deps,listeners,signals,status,root};
}
const unavailable = "FEISHU_UNAVAILABLE";
for (const [name,response] of [["blocked",null],["internal-error",1000040343],["terminal",1]]) {
  test("F2-C-C1-C3-real-sdk-" + name, async t => {
    const f = await fixture(t);
    const sdk = await loadLark();
    await tick();
    const before = process.getActiveResourcesInfo().sort();
    const urls = [];
    f.deps.reconnectDelaysMs = [];
    f.deps.createWSClient = callbacks => new sdk.WSClient({...callbacks, loggerLevel:sdk.LoggerLevel.fatal,
      httpInstance:{ request:async req => {
        urls.push(req.url);
        if (response === null) throw Error("blocked");
        return {code:response, msg:"fixture", data:{}};
      }}});
    try {
      await f.runtime.start();
      await tick();
      assert.ok(urls.length > 0 && urls.every(url => url.endsWith("/callback/ws/endpoint")));
      if (response === 1) {
        f.status("starting", unavailable);
        assert.deepEqual(f.signals, ["connecting","failed"]);
      } else {
        f.status("starting");
        assert.deepEqual(f.signals, ["connecting"]); f.clock.advance(14999); f.status("starting");
        f.clock.advance(1); f.status("starting", unavailable);
      }
    } finally {
      await f.runtime.stop();
      await tick();
      assert.deepEqual(process.getActiveResourcesInfo().sort(), before);
    }
  });
}
test("F2-C-C1-C3-ready-lost-reconnected", async t => {
  const f = await fixture(t,{autoReady:true});
  await f.runtime.start(); f.status("running");
  f.paseo.online = false; f.status("running","PASEO_UNAVAILABLE");
  const socket = f.lark.sockets[0];
  socket.onReconnecting(); f.status("starting",unavailable);
  socket.onReconnected(); f.status("running","PASEO_UNAVAILABLE");
  f.paseo.online = true; f.status("running");
  assert.equal(f.clock.pending,0);
});
test("F2-C-C1-C3-terminal-rebuild-ignores-old-socket", async t => {
  const f = await fixture(t,{autoReady:true});
  await f.runtime.start();
  const old = f.lark.sockets[0];
  f.lark.autoReady = false;
  old.onError(Error("fixture")); f.status("starting",unavailable);
  await delay(35);
  assert.equal(f.lark.sockets.length,2);
  old.onReady(); f.status("starting",unavailable);
  f.lark.sockets[1].onReady(); f.status("running");
  assert.deepEqual(f.signals, ["connecting","ready","failed","connecting","ready"]);
});
test("F2-C-C3-pairing-requires-ready-and-late-ready-recovers", async t => {
  const f = await fixture(t);
  await f.runtime.start();
  await assert.rejects(f.runtime.pairing.create("one"), {code:unavailable});
  f.clock.advance(15000); f.status("starting",unavailable);
  f.lark.sockets[0].onReady(); f.status("running");
});
test("F2-C-C3-stop-restart-deadline-and-generation", async t => {
  const f = await fixture(t);
  await f.runtime.start();
  const old = f.lark.sockets[0], previous = f.listeners[0];
  assert.equal(f.clock.pending,1);
  f.clock.advance(7000);
  await f.runtime.stop(); assert.equal(f.clock.pending,0);
  old.onReady(); f.status("stopped");
  assert.deepEqual(f.signals, ["connecting"]);
  await f.runtime.start(); previous("ready"); old.onReady(); f.status("starting");
  f.clock.advance(8000); f.status("starting");
  f.clock.advance(7000); f.status("starting",unavailable);
  await f.runtime.credentials.restart(); await f.runtime.start();
  assert.equal(f.clock.pending,1); f.status("starting");
  await f.runtime.stop(); assert.equal(f.clock.pending,0);
});
test("F2-C-C2-invalid-id-start-test-save", async t => {
  const f = await fixture(t,{appId:"cli_legacy"});
  let requests = 0;
  const createClient = f.deps.createClient;
  f.deps.createClient = (...args) => ({...createClient(...args),request:async () => { requests++; return {code:0}; }});
  const file = join(f.root,"secrets","app.json");
  const original = await readFile(file,"utf8");
  await f.runtime.start(); f.status("error","FEISHU_AUTH");
  for (const method of ["test","save"]) {
    await assert.rejects(f.runtime.credentials[method]({appId:"cli_invalid",appSecret:"fake"}),{code:"FEISHU_AUTH"});
    await assert.rejects(f.runtime.credentials[method]({appId:"cli_invalid"}),{code:"FEISHU_AUTH"});
  }
  assert.equal(requests,0); assert.equal(f.lark.started,0);
  assert.equal(await readFile(file,"utf8"),original);
  assert.equal((await f.runtime.credentials.get()).appId,"cli_legacy");
});
