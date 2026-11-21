import assert from "node:assert/strict";
import test from "node:test";
import { registerAgents } from "../../server/rpc/register.ts";
import { agentsList } from "../../shared/contracts.ts";
import { FakePaseo } from "../fakes/fake-paseo.ts";

function fixture() {
  const fake = new FakePaseo();
  let invoke!: () => Promise<ReturnType<typeof agentsList.output.parse>>;
  const stop = registerAgents({ handle(contract, handler) {
    assert.equal(contract.name, agentsList.name);
    invoke = async () => agentsList.output.parse(await (handler as Function)({}, { paseo: fake.api }));
  } });
  return { fake, stop, invoke };
}
test("F2-B-4-agents-list-pages-filter-sort-limit", async () => {
  const { fake, invoke, stop } = fixture();
  fake.agentRows = Array.from({length: 503}, (_, index) => ({ id: String(index), updatedAt: new Date(index * 1000).toISOString(),
    title: index === 501 ? null : "t".repeat(210), cwd: "x".repeat(510), archivedAt: index === 502 ? "archived" : null }));
  const result = await invoke(); assert.ok(result.ok);
  assert.equal(fake.agentPages.length, 252); assert.equal(fake.agentPages[1], "2");
  assert.equal(result.truncated, true); assert.equal(result.agents.length, 500);
  assert.deepEqual(result.agents.map(row => row.agentId), Array.from({length: 500}, (_, index) => String(501-index)));
  assert.equal(result.agents[0].title, null); assert.equal(result.agents[1].title?.length, 200); assert.equal(result.agents[0].cwd?.length, 500);
  stop(); assert.deepEqual(await invoke(), {ok:false, code:"STOPPED"});
});
test("F2-B-4-agents-list-failure-deadline-and-cleanup", async () => {
  const { fake, invoke, stop } = fixture();
  fake.online = false; assert.deepEqual(await invoke(), {ok:false, code:"PASEO_UNAVAILABLE"});
  fake.agentListGate = new Promise(() => {});
  assert.deepEqual(await invoke(), {ok:false, code:"PASEO_UNAVAILABLE"});
  const pending = invoke(); stop(); assert.deepEqual(await pending, {ok:false, code:"STOPPED"});
});
