import type { GCapabilitiesV1 } from "../../shared/g-common.ts";

export type ResolvedSlot = {
  slotId: string;
  agentId: string;
  displayName: string;
};

// G5 replaces this port with an effective-slot source backed by persisted role
// revisions. G3 only resolves the operator's current declaration.
export interface RoleSlotSource {
  resolve(slotId: string): ResolvedSlot | null;
}

export function declaredRoleSlots(declaration: GCapabilitiesV1): RoleSlotSource {
  const slots = new Map(declaration.roleSlots.map(slot => [slot.slotId, slot]));
  return {
    resolve(slotId) {
      const slot = slots.get(slotId);
      return slot ? { slotId: slot.slotId, agentId: slot.agentId, displayName: slot.displayName } : null;
    },
  };
}
