import assert from "node:assert/strict";
import syncFs, { renameSync } from "node:fs";
import * as fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import test from "node:test";
import { createManagerMenu, createSetupService } from "../../server/bots/manager-menu.ts";
import { BotOperationsStore } from "../../server/store/bot-operations.ts";

const replace = renameSync;

const ttl = 30 * 60_000;

async function fixture(t, { realHandoff = false } = {}) {
  const root = await fs.mkdtemp(join(tmpdir(), "b6-rework2-"));
  const dataFile = join(root, "bot-operations.v1.json");
  const store = new BotOperationsStore({ root });
  await store.load();
  const starts = [], patches = [];
  const state = { now: 0, verifiedAt: "v1", owner: "owner", patch: async () => {} };
  let sequence = 0, sent = 0;
  const ports = {
    appId: "cli_manager", locale: "en", store, now: () => state.now,
    identity: () => ({ appId: "cli_manager", openId: state.owner, verifiedAt: state.verifiedAt }),
    config: async () => ({ directories: { version: 1, directories: [{ key: "w", name: "Work", path: root }], autoCreateRoot: root } }),
    catalog: async () => [{
      provider: "codex", label: "Codex", enabled: true, status: "ready",
      models: [{ id: "m", label: "Model" }], modes: [{ id: "auto", label: "Default" }],
    }],
    send: async () => ({ messageId: "msg" + (++sent), chatId: "private" }),
    update: async messageId => { patches.push(messageId); await state.patch(messageId); },
    start: async id => { starts.push(id); },
    cancel: async () => {},
    randomId: () => "id" + (++sequence),
  };
  const wizard = realHandoff
    ? await createSetupService({
      ...ports, sweepIntervalMs: 60_000,
      registerApp: async () => { starts.push("sdk"); throw new Error("Unexpected SDK call"); },
      secrets: () => { throw new Error("Unexpected credentials access"); },
    })
    : createManagerMenu(ports);
  t.after(async () => {
    await wizard.stop();
    await store.close();
    await fs.rm(root, { recursive: true, force: true });
  });
  const open = (owner = state.owner) => wizard.menu({ eventKey: "new_bot", operatorOpenId: owner });
  await open();
  const act = (revision, formValue) => wizard.action({
    operatorOpenId: "owner", chatId: "private", messageId: "msg1",
    value: { action: "new_bot_submit", formId: "id1", revision, direction: "next" }, formValue,
  });
  async function selectModel() {
    await act(0, { role: "Bot", directoryKey: "w", providerModel: JSON.stringify(["codex", "m"]) });
  }
  const onPublish = (phase, run) => {
    const mock = t.mock.method(syncFs, "renameSync", (from, to) => {
      if (to === dataFile && JSON.parse(syncFs.readFileSync(from, "utf8")).operations.id2?.phase === phase) {
        run(() => replace(from, to));
      } else {
        replace(from, to);
      }
    });
    syncBuiltinESMExports();
    t.after(() => {
      mock.mock.restore();
      syncBuiltinESMExports();
    });
  };
  const readOperations = () => JSON.parse(syncFs.readFileSync(dataFile, "utf8")).operations;
  return { wizard, state, starts, patches, store, ports, open, act, selectModel, onPublish, readOperations };
}

for (const [number, invalidation] of [["01", "expiry"], ["02", "verification generation"]]) {
  test("B6-返工2-" + number + " (" + invalidation + ") during atomic publish leaves no operation or registration", async t => {
    const f = await fixture(t);
    await f.selectModel();
    f.state.now = ttl - 1;
    const entered = Promise.withResolvers();
    f.onPublish("starting", publish => {
      const before = f.readOperations();
      publish();
      // Invalidate after the synchronous replacement, before the caller resumes.
      queueMicrotask(() => {
        if (invalidation === "expiry") f.state.now++;
        else f.state.verifiedAt = "v2";
        entered.resolve(before);
      });
    });
    assert.equal((await f.act(1, { modeId: "auto" })).toast.type, "info");
    assert.deepEqual(await entered.promise, {});
    await f.store.drain();
    await nextTurn();
    await f.wizard.stop();
    assert.deepEqual({ starts: f.starts, operations: f.readOperations() }, { starts: [], operations: {} });
  });
}

test("B6-返工2-03 failed PATCH neither starves other cards nor queues overlapping sweeps", async t => {
  const f = await fixture(t);
  f.state.owner = "owner2";
  await f.open("owner2");
  f.state.now = ttl;
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  f.state.patch = async messageId => {
    if (messageId !== "msg1") return;
    entered.resolve();
    await release.promise;
    throw new Error("Message unavailable");
  };
  const first = f.wizard.expireForms();
  await entered.promise;
  const overlap = f.wizard.expireForms();
  release.resolve();
  await Promise.allSettled([first, overlap]);
  await Promise.allSettled([f.wizard.expireForms()]);
  const forms = f.store.get().wizardForms;
  assert.deepEqual({
    patches: f.patches, firstClosed: forms.id1.closed, firstWithdrawn: forms.id1.withdrawn,
    secondClosed: forms.id3.closed, secondWithdrawn: forms.id3.withdrawn,
  }, { patches: ["msg1", "msg2", "msg1"], firstClosed: true, firstWithdrawn: undefined,
    secondClosed: true, secondWithdrawn: true });
});

test("B6-返工2-04 an expired acceptance does not retry atomic replacement", async t => {
  const f = await fixture(t);
  await f.selectModel();
  f.state.now = ttl - 1;
  const entered = Promise.withResolvers();
  let attempts = 0;
  f.onPublish("starting", publish => {
    if (++attempts !== 1) return publish();
    f.state.now++;
    entered.resolve();
    throw Object.assign(new Error("File busy"), { code: "EBUSY" });
  });
  assert.equal((await f.act(1, { modeId: "auto" })).toast.type, "info");
  await entered.promise;
  await f.store.drain();
  await nextTurn();
  await f.wizard.stop();
  assert.deepEqual({ attempts, starts: f.starts, operations: f.readOperations() }, { attempts: 1, starts: [], operations: {} });
});

for (const [number, invalidation] of [["05", "expiry"], ["06", "verification generation"], ["07", "stop"]]) {
  test("B6-返工2-" + number + " (" + invalidation + ") during durable handoff prevents the SDK call", async t => {
    const f = await fixture(t, { realHandoff: true });
    await f.selectModel();
    f.state.now = ttl - 1;
    const entered = Promise.withResolvers();
    let stopping;
    f.onPublish("needs_reconciliation", publish => {
      const before = f.readOperations();
      publish();
      queueMicrotask(() => {
        if (invalidation === "expiry") f.state.now++;
        else if (invalidation === "verification generation") f.state.verifiedAt = "v2";
        else stopping = f.wizard.stop();
        entered.resolve(before);
      });
    });
    assert.equal((await f.act(1, { modeId: "auto" })).toast.type, "info");
    assert.equal((await entered.promise).id2?.phase, "starting");
    await f.store.drain();
    await nextTurn();
    await (stopping ?? f.wizard.stop());
    assert.deepEqual({ starts: f.starts, operations: f.readOperations() }, { starts: [], operations: {} });
  });
}


test('polish4 timeouts reuse an outstanding catalog query across retries', {timeout:8000}, async t => {
  const f=await fixture(t);
  const gate=Promise.withResolvers(); let calls=0;
  f.ports.catalog=async()=>{calls++;return gate.promise;};
  const wizard=createManagerMenu(f.ports);
  t.after(async()=>{gate.resolve([]);await wizard.stop();});
  const event={operatorOpenId:'owner',chatId:'private',messageId:'msg1',value:{action:'new_bot_submit',formId:'id1',revision:0,direction:'next'},formValue:{role:'Bot',directoryKey:'w',providerModel:JSON.stringify(['codex','m'])}};
  assert.equal((await wizard.action(event)).toast.type,'error');
  assert.equal((await wizard.action(event)).toast.type,'error');
  assert.equal(calls,1);
});

test('polish4 retain bounded withdrawn history while preserving other forms', async t => {
  const f=await fixture(t); const form=f.store.get().wizardForms.id1;
  await f.store.update(d=>{for(let i=0;i<102;i++) d.wizardForms['old'+i]={...form,expiresAt:i,closed:true,withdrawn:true}; d.wizardForms.unwithdrawn={...form,expiresAt:0,closed:true,withdrawn:false};});
  const wizard=createManagerMenu(f.ports); t.after(()=>wizard.stop());
  f.state.owner='owner2';
  await wizard.menu({eventKey:'new_bot',operatorOpenId:'owner2'});
  const forms=f.store.get().wizardForms;
  assert.equal(Object.values(forms).filter(x=>x.withdrawn).length,100);
  assert.equal(forms.old0,undefined); assert.equal(forms.old1,undefined);
  assert.ok(forms.old2); assert.ok(forms.unwithdrawn); assert.ok(forms.id1);
});

test('polish4 discard refuses mismatched phase and error code', async t => {
  const f=await fixture(t); const {discardUnstartedProvision}=await import('../../server/bots/provision.ts');
  const base={managerAppId:'cli_manager',managerOwnerOpenId:'owner',formMessageId:'msg',name:'Bot',description:'',provider:'codex',model:'m',cwd:'work'};
  await f.store.update(d=>{d.operations.a={...base,id:'a',phase:'awaiting_confirmation'}; d.operations.b={...base,id:'b',phase:'needs_reconciliation',errorCode:'REGISTRATION_UNKNOWN'}; d.operations.c={...base,id:'c',phase:'starting'};});
  await discardUnstartedProvision(f.store,'a','starting');
  await discardUnstartedProvision(f.store,'b','needs_reconciliation');
  await discardUnstartedProvision(f.store,'c','needs_reconciliation');
  assert.deepEqual(Object.keys(f.store.get().operations).sort(),['a','b','c']);
});
