import assert from "node:assert/strict";
import test from "node:test";
import { authorizeSource, checkSession, resolveTarget, slotLabel } from "../../../server/transfer/plan.ts";
import { declaredRoleSlots } from "../../../server/transfer/slots.ts";
import { APP, ASSISTANT, OTHER_APP, QUESTION, declaration, ready } from "./fakes.ts";

const slots = declaredRoleSlots(declaration);

test("G3-01c execution authorization refuses a changed app, agent, grant, route or binding generation", () => {
  const session = ready();
  assert.deepEqual(authorizeSource("agent-question", "to-assistant", declaration, session), {
    ok: true,
    authorization: { binding: declaration.bindings[0], route: declaration.routes[0] },
  });
  for (const [agentId, routeId, manifest, scope] of [
    ["agent-question", "to-assistant", declaration, ready([QUESTION, ASSISTANT], OTHER_APP)],
    ["agent-outsider", "to-assistant", declaration, session],
    ["agent-assistant", "to-assistant", declaration, session],
    ["agent-question", "to-coding", declaration, session],
    ["agent-question", "unknown", declaration, session],
    ["agent-question", "to-assistant", declaration, ready([{ ...QUESTION, chatId: "oc_moved" }, ASSISTANT])],
    ["agent-question", "to-assistant", declaration, ready([{ ...QUESTION, boundAt: "2026-02-02T00:00:00.000Z" }, ASSISTANT])],
    ["agent-question", "to-assistant", declaration, ready([ASSISTANT])],
  ] as const) {
    assert.deepEqual(authorizeSource(agentId, routeId, manifest, scope), { ok: false, code: "G_NOT_AUTHORIZED" },
      [agentId, routeId].join(":"));
  }
  const noGrant = { ...declaration, capabilities: [{ bindingId: "question", capability: "notify" as const }] };
  assert.deepEqual(authorizeSource("agent-question", "to-assistant", noGrant, session),
    { ok: false, code: "G_NOT_AUTHORIZED" });
});

test("G3-01d a stale source binding is refused before target details are considered", () => {
  // The slot is also missing, but authorization runs first and owns the result.
  const manifest = { ...declaration, roleSlots: declaration.roleSlots.filter(slot => slot.slotId !== "assistant") };
  assert.deepEqual(authorizeSource("agent-question", "to-assistant", manifest,
    ready([{ ...QUESTION, boundAt: "2026-03-03T00:00:00.000Z" }, ASSISTANT])), { ok: false, code: "G_NOT_AUTHORIZED" });
  const empty = { resolve: () => null };
  assert.deepEqual(resolveTarget(manifest, declaration.routes[0], "agent-question", empty),
    { ok: false, code: "NOT_CONFIGURED" });
});

test("G3-02a the target comes from the effective slot and rejects a missing slot or self transfer", () => {
  assert.deepEqual(resolveTarget(declaration, declaration.routes[0], "agent-question", slots), {
    ok: true, slot: { slotId: "assistant", agentId: "agent-assistant", displayName: "助理" },
  });
  // G5 may later point the same slot at a different current agent.
  const moved = { resolve: (slotId: string) => slotId === "assistant"
    ? { slotId: "assistant", agentId: "agent-assistant-new", displayName: "助理" } : null };
  assert.deepEqual(resolveTarget(declaration, declaration.routes[0], "agent-question", moved), {
    ok: true, slot: { slotId: "assistant", agentId: "agent-assistant-new", displayName: "助理" },
  });
  assert.deepEqual(resolveTarget(declaration, declaration.routes[0], "agent-question", { resolve: () => null }),
    { ok: false, code: "NOT_CONFIGURED" });
  assert.deepEqual(resolveTarget(declaration, declaration.routes[3], "agent-question", slots),
    { ok: false, code: "G_NOT_AUTHORIZED" });
  assert.deepEqual(resolveTarget(declaration, declaration.routes[0], "agent-question",
    { resolve: () => ({ slotId: "not-declared", agentId: "agent-x", displayName: "X" }) }),
    { ok: false, code: "NOT_CONFIGURED" });
});

test("G3-02b session readiness maps to the closed rejection codes and the receipt names the declared slot", () => {
  assert.deepEqual(checkSession({ kind: "stopped" }), { ok: false, code: "STOPPED" });
  assert.deepEqual(checkSession({ kind: "not_configured" }), { ok: false, code: "NOT_CONFIGURED" });
  assert.deepEqual(checkSession({ kind: "unavailable" }), { ok: false, code: "PASEO_UNAVAILABLE" });
  const session = ready();
  assert.deepEqual(checkSession(session), { ok: true, session });
  assert.equal(slotLabel(declaration, declaration.routes[0], slots), "助理");
  assert.equal(slotLabel(declaration, declaration.routes[0]), "助理");
  assert.equal(APP === OTHER_APP, false);
});
