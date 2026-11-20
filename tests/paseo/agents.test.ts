import test from "node:test";
import assert from "node:assert/strict";
import { FakePaseo } from "../fakes/fake-paseo.ts";
import { FakeClock } from "../fakes/fake-clock.ts";
import { createAgentPort } from "../../server/paseo/agents.ts";

test("D1-D4-receipts-snapshot-steer-send-classification", async () => {
  const p = new FakePaseo();
  p.receipts = false;
  assert.equal(await p.receiptsSupported(), false);
  p.missing = true;
  assert.equal(await p.snapshot("a"), null);
  p.missing = false; p.archived = true; p.finish = "timeout";
  assert.deepEqual(await p.snapshot("a"), { archived: true, busy: true });
  assert.equal(await p.send("a","in","k"), "accepted");
  assert.equal(await p.send("a","in","k"), "accepted");
  assert.equal(p.received.size, 1);
  assert.equal(await p.send("a","different","k"), "duplicate");
  assert.deepEqual(p.calls[0], { id:"a", text:"in", messageId:"k", activeTurnBehavior:"steer" });
  for (const message of ["agent_turn_changed","agent_request_outcome_unknown","Timeout waiting for message","other"]) {
    p.errors.push(Error(message));
    assert.equal(await p.send("a","in","k"), "uncertain");
  }
  p.sendGate = new Promise(() => {});
  const timed = createAgentPort({ api: p.api, receiptsSupported: () => true }, { callTimeoutMs: 2 });
  assert.equal(await timed.send("a","in","k"), "uncertain");
});
test("D1-canonical-paged-interleaved", async () => {
  const p = new FakePaseo();
  p.pageSize = 1;
  p.append("a","old",{ type:"assistant_message",text:"before" });
  const boundary = await p.tail("a");
  assert.deepEqual(boundary, {epoch:"e",seq:1});
  await p.send("a","user","key");
  p.append("a","key",{ type:"assistant_message",text:"final" });
  await p.send("a","external client","external");
  assert.deepEqual(await p.finalReply("a",boundary,"key",5), { kind:"reply",text:"final" });
});
test("D1-canonical-no-message-id", async () => {
  const p = new FakePaseo();
  p.omitId = true;
  const after = await p.tail("a");
  await p.send("a","user","key");
  assert.deepEqual(await p.finalReply("a",after,"key",1),{kind:"attention",reason:"unmatched"});
  for (const reason of ["error","permission"] as const) {
    p.finish = reason;
    assert.deepEqual(await p.finalReply("a",after,"key",1),{kind:"attention",reason});
  }
  p.finish = "timeout";
  assert.deepEqual(await p.finalReply("a",after,"key",1),{kind:"pending"});
});
test("D4-clock-advance-cancel", () => {
  const c = new FakeClock();
  const seen: string[] = [];
  const timer = c.setTimeout(() => seen.push("cancel"), 2);
  c.clearTimeout(timer);
  c.setTimeout(() => seen.push(c.now()), 5);
  c.advance(4);
  assert.deepEqual(seen, []);
  c.advance(1);
  assert.deepEqual(seen,[c.now()]);
  assert.equal(c.pending,0);
});
