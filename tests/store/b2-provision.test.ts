import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BotOperationsStore } from "../../server/store/bot-operations.ts";

const api = await import("../../server/bots/provision.ts").catch(() => ({})) as Record<string, any>;
const input = { id: "op1", managerAppId: "cli_manager", managerOwnerOpenId: "owner", formMessageId: "form1", name: "Bot", description: "desc", provider:"codex", model:"model", cwd: "/work" };

test("B2-01 persisted acceptance deduplicates concurrent delivery and rejects unrelated work", async () => {
  assert.equal(typeof api.acceptProvision, "function");
  const root = await mkdtemp(join(tmpdir(), "b2-"));
  const store = new BotOperationsStore({ root });
  try {
    await store.load();
    const [a,b] = await Promise.all([api.acceptProvision(store, input), api.acceptProvision(store, { ...input, id: "op2" })]);
    assert.equal(a.operation.id, "op1"); assert.equal(b.operation.id, "op1");
    assert.deepEqual([a.kind, b.kind].sort(), ["accepted", "duplicate"]);
    const busy = await api.acceptProvision(store, { ...input, id: "op3", formMessageId: "other" });
    assert.equal(busy.kind, "busy"); assert.equal(busy.operation.id, "op1");
    await assert.rejects(api.acceptProvision(store, { ...input, managerOwnerOpenId: "impostor" }));
    await store.close();
    const reopened = new BotOperationsStore({ root }); await reopened.load();
    assert.equal((await api.acceptProvision(reopened, { ...input, id: "op4" })).operation.id, "op1");
    await reopened.close();
  } finally { await store.close(); await rm(root, { recursive: true, force: true }); }
});

test("B2-11 rejects untrusted initial state, releases terminal operations and blocks reconciliation", async () => {
  assert.equal(typeof api.acceptProvision,"function");
  const root=await mkdtemp(join(tmpdir(),"b2-guard-")); const store=new BotOperationsStore({root});
  try {
    await store.load();
    await assert.rejects(api.acceptProvision(store,{...input,appId:"cli_forged",confirmationMessageId:"fake"}));
    assert.equal(Object.keys(store.get().operations).length,0);
    await api.acceptProvision(store,input);
    for(const phase of ["cancelled","expired"]) {
      await store.update(d=>{d.operations.op1.phase=phase;});
      assert.equal((await api.acceptProvision(store,{...input,id:"op2",formMessageId:"other"})).kind,"accepted");
      assert.equal(store.get().operations.op2?.phase,"starting");
      assert.equal(store.get().operations.op2?.formMessageId,"other");
      await store.update(d=>{delete d.operations.op2;});
    }
    for (const code of [undefined, "REGISTRATION_UNKNOWN", "CREDENTIAL_SAVE_UNKNOWN", "OTHER"]) {
      await store.update(d=>{d.operations.op1.phase="needs_reconciliation"; if (code) d.operations.op1.errorCode=code; else delete d.operations.op1.errorCode;});
      assert.equal((await api.acceptProvision(store,{...input,id:"op2",formMessageId:"other"})).kind,"busy");
      assert.equal(store.get().operations.op2,undefined);
    }
  } finally {await store.close();await rm(root,{recursive:true,force:true});}
});
