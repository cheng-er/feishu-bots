// P022-B4 返工 1: permissionsRead counts pending entries it cannot read; permissions() keeps its old result.
import assert from "node:assert/strict";
import test from "node:test";
import { createAgentPort } from "../../server/paseo/agents.ts";

function portWith(pending: unknown) {
  return createAgentPort({
    api: { agents: { ref: () => ({ refresh: async () => ({ agent: { archivedAt: null, pendingPermissions: pending } }) }) } },
    receiptsSupported: () => true,
  } as unknown as Parameters<typeof createAgentPort>[0], {});
}

test("P022-B4-P1 unreadable entries are counted, readable ones listed", async () => {
  const port = portWith([{ id: "r1", kind: "tool", name: "Bash" }, { kind: "tool", name: "Bash" }, null, { id: "" }]);
  const read = await port.permissionsRead!("agent");
  assert.deepEqual(read.requests.map(request => request.requestId), ["r1"]);
  assert.equal(read.unreadable, 3);
  assert.deepEqual((await port.permissions("agent")).map(request => request.requestId), ["r1"]);
});

test("P022-B4-P2 an empty or missing list reads as nothing pending", async () => {
  for (const pending of [[], undefined]) {
    assert.deepEqual(await portWith(pending).permissionsRead!("agent"), { requests: [], unreadable: 0 });
  }
});
