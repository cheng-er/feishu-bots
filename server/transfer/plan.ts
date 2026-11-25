import type { GCapabilitiesV1, GBindingDeclaration, GRoute } from "../../shared/g-common.ts";
import type { Binding } from "../../shared/state.ts";
import { declaredSlot, hasTransferGrant, transferBinding, transferRoute } from "./declaration.ts";
import type { ResolvedSlot, RoleSlotSource } from "./slots.ts";
import type { TransferSession } from "./types.ts";

export type TransferRejectionCode =
  | "G_INVALID_DATA" | "G_NOT_AUTHORIZED" | "G_REQUEST_CONFLICT" | "G_BUSY"
  | "NOT_CONFIGURED" | "STOPPED" | "INTERNAL" | "AGENT_GONE" | "PASEO_UNAVAILABLE"
  | "FEISHU_AUTH" | "FEISHU_RATE_LIMIT" | "FEISHU_REJECTED" | "FEISHU_UNAVAILABLE";

export type ReadySession = Extract<TransferSession, { kind: "ready" }>;

export type SourceAuthorization = {
  binding: GBindingDeclaration;
  route: GRoute;
};

export type SessionCheck = { ok: true; session: ReadySession } | { ok: false; code: TransferRejectionCode };
export type SourceCheck = { ok: true; authorization: SourceAuthorization } | { ok: false; code: TransferRejectionCode };
export type TargetCheck = { ok: true; slot: ResolvedSlot } | { ok: false; code: TransferRejectionCode };

export function checkSession(session: TransferSession): SessionCheck {
  switch (session.kind) {
    case "stopped": return { ok: false, code: "STOPPED" };
    case "not_configured": return { ok: false, code: "NOT_CONFIGURED" };
    case "unavailable": return { ok: false, code: "PASEO_UNAVAILABLE" };
    case "ready": return { ok: true, session };
  }
}

// Execution-time source authorization. Order matters: a stale app or binding is refused
// before route or target details are considered.
export function authorizeSource(
  agentId: string, routeId: string, declaration: GCapabilitiesV1, session: ReadySession,
): SourceCheck {
  if (declaration.appId !== session.appId) return { ok: false, code: "G_NOT_AUTHORIZED" };
  const binding = transferBinding(declaration, agentId);
  if (!binding || !hasTransferGrant(declaration, binding.bindingId)) return { ok: false, code: "G_NOT_AUTHORIZED" };
  const route = transferRoute(declaration, routeId, binding.bindingId);
  if (!route) return { ok: false, code: "G_NOT_AUTHORIZED" };
  if (currentBinding(session, binding) === null) return { ok: false, code: "G_NOT_AUTHORIZED" };
  return { ok: true, authorization: { binding, route } };
}

export function currentBinding(
  session: ReadySession, binding: Pick<GBindingDeclaration, "agentId" | "chatId" | "boundAt">,
): Binding | null {
  return session.bindings.find(row =>
    row.agentId === binding.agentId && row.chatId === binding.chatId && row.boundAt === binding.boundAt) ?? null;
}

export function resolveTarget(
  declaration: GCapabilitiesV1, route: Pick<GRoute, "targetSlotId">, agentId: string, slots: RoleSlotSource,
): TargetCheck {
  const slot = slots.resolve(route.targetSlotId);
  if (!slot) return { ok: false, code: "NOT_CONFIGURED" };
  if (slot.agentId === agentId) return { ok: false, code: "G_NOT_AUTHORIZED" };
  if (!declaredSlot(declaration, slot.slotId)) return { ok: false, code: "NOT_CONFIGURED" };
  return { ok: true, slot };
}

// The source receipt names the declared slot, so a reused confirmation keeps a stable
// label even if G5 later points the slot at another agent.
export function slotLabel(declaration: GCapabilitiesV1, route: Pick<GRoute, "targetSlotId">, slots?: RoleSlotSource): string {
  const declared = declaredSlot(declaration, route.targetSlotId)?.displayName;
  if (declared !== undefined) return declared;
  return slots?.resolve(route.targetSlotId)?.displayName ?? route.targetSlotId;
}
