import assert from "node:assert/strict";
import test from "node:test";
import { decideStop, stopCandidates } from "../../server/commands/stop.ts";
import type { Binding, Job } from "../../shared/state.ts";

const now = "2026-01-01T00:00:00.000Z";
const binding: Binding = { chatId: "chat", ownerOpenId: "owner", agentId: "agent", boundAt: now };
const stopped: Job = { id: "job", chatId: "chat", agentId: "agent", text: "work", createdAt: now,
  dispatch: "sent", after: { epoch: "e", seq: 1 }, reply: null, card: null, stoppedAt: now };

test("V6 busy host cannot attribute an already stopped turn", () => {
  const decision = decideStop(binding, [stopped], { archived: false, busy: true, activeTurnId: "turn-1" },
    new Map([["job", "turn-1"]]));
  assert.notEqual(decision.kind, "cancel");
  assert.equal(stopCandidates(binding, [stopped]).length, 0);
});
