import { BotSetupOperationSchema, type BotOperationsStore, type BotSetupOperation } from "../store/bot-operations.ts";

export type ProvisionInput = Omit<BotSetupOperation, "phase">;
export type Acceptance = { kind: "accepted" | "duplicate" | "busy"; operation: BotSetupOperation };

// Call only after authenticating the form, its owner and its trusted snapshot.
// The store serializes the lookup and insert as one durable transaction.
export async function acceptProvision(store: BotOperationsStore, input: ProvisionInput): Promise<Acceptance> {
  const proposed = BotSetupOperationSchema.parse({ ...input, phase: "starting" });
  let result: Acceptance | undefined;
  await store.update(draft => {
    const operations = Object.values(draft.operations);
    const same = operations.find(op => op.managerAppId === proposed.managerAppId && op.formMessageId === proposed.formMessageId);
    if (same) {
      if (same.managerOwnerOpenId !== proposed.managerOwnerOpenId) throw new Error("Form owner mismatch");
      result = { kind: "duplicate", operation: same };
      return;
    }
    const active = operations.find(op => !["complete", "cancelled", "expired"].includes(op.phase));
    if (active) { result = { kind: "busy", operation: active }; return; }
    if (draft.operations[proposed.id]) throw new Error("Operation ID already exists");
    draft.operations[proposed.id] = proposed;
    result = { kind: "accepted", operation: proposed };
  });
  if (!result) throw new Error("Acceptance transaction returned no result");
  return structuredClone(result);
}
