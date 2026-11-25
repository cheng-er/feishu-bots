import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";

const model = "ten-second-stream";
const turnTimeoutMs = 30_000;

async function waitForTurnCompletion(events, expectedTurnId) {
  const deadline = Date.now() + turnTimeoutMs;
  while (Date.now() < deadline) {
    const failed = events.find(event => event.type === "turn_failed" || event.type === "subscription_error");
    assert(!failed, "synthetic timeline subscription or turn failed");
    const completed = events.find(event =>
      event.type === "turn_completed" && (!expectedTurnId || event.turnId === expectedTurnId));
    if (completed) return completed;
    await delay(100);
  }
  assert.fail("timed out waiting for mock turn_completed");
}

export async function runMockAgents(client, cwd, emit) {
  const agentIds = [];
  for (let index = 0; index < 2; index++) {
    const { id } = await client.createAgent({ provider: "mock", model, cwd });
    const { agent } = await client.fetchAgent({ agentId: id, timeout: 5000 });
    assert.equal(agent.id, id);
    assert.equal(agent.provider, "mock");
    agentIds.push(id);
  }
  assert.equal(new Set(agentIds).size, 2, "mock agents must have distinct IDs");
  emit("F8c-22 mock agents created and read back", { provider: "mock", model, agentIds });

  const [agentId] = agentIds;
  const events = [];
  const subscription = client.subscribeAgentTimeline(agentId, message => {
    if (message.type === "agent.timeline.error") events.push({ type: "subscription_error" });
    if (message.type === "agent_stream" && message.payload.agentId === agentId) events.push(message.payload.event);
  });
  try {
    await subscription.ready;
    await client.sendMessage(agentId, "Run a synthetic streaming turn.");
    const { turnId } = await waitForTurnCompletion(events);
    assert(turnId, "mock completion did not include a turn ID");
    const chunks = events.filter(event =>
      event.type === "timeline" && event.turnId === turnId &&
      event.item.type === "assistant_message" && event.item.text.trim());
    assert(chunks.length >= 2, "mock turn did not deliver multiple live assistant text chunks");
    emit("F8c-23 mock streamed text and completed", { agentId, turnId, textChunks: chunks.length });

    events.length = 0;
    await approveMockPlan(client, agentId, events, emit);
  } finally {
    await subscription.release();
  }
}

async function approveMockPlan(client, agentId, events, emit) {
  await client.sendMessage(agentId, "emit a synthetic plan approval");
  assert.equal((await client.waitForFinish(agentId, turnTimeoutMs)).status, "permission");
  const readAgent = async () => (await client.fetchAgent({ agentId, timeout: 5000 })).agent;
  const pending = (await readAgent()).pendingPermissions;
  assert.equal(pending.length, 1, "expected exactly one pending mock plan approval");
  const [request] = pending;
  assert.equal(request.kind, "plan");
  assert.equal(request.provider, "mock");
  const action = request.actions?.find(candidate => candidate.id === "implement");
  assert.equal(action?.behavior, "allow", "mock plan must offer an allow action");
  const response = { behavior: "allow", selectedActionId: action.id };
  const resolved = await client.respondToPermissionAndWait(agentId, request.id, response, 10_000);
  assert.equal(resolved.agentId, agentId);
  assert.equal(resolved.requestId, request.id);
  assert.deepEqual(resolved.resolution, response);
  const turnId = /^mock-plan-(.+)$/.exec(request.id)?.[1];
  assert(turnId, "mock plan request did not identify its turn");
  await waitForTurnCompletion(events, turnId);
  const completed = await client.waitForFinish(agentId, turnTimeoutMs);
  assert.equal(completed.status, "idle");
  assert.equal((await readAgent()).pendingPermissions.length, 0);
  emit("F8c-24 mock plan approved through daemon API", {
    agentId, turnId, requestId: request.id, kind: request.kind, resolution: resolved.resolution, pendingAfter: 0,
  });
}
