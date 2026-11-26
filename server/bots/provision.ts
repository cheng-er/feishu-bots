import { BotSetupOperationSchema, type BotOperationsStore, type BotSetupOperation } from "../store/bot-operations.ts";

import { AUTO_DIRECTORY_KEY, validateWizardSelection, type WizardSnapshot } from "../../shared/provision.ts";
import { directoryFingerprint } from "../paseo/provision-agent.ts";
import { planAutoDirectory, validatePresetDirectory } from "../store/provision-directory.ts";

// Invoke before durable acceptance, using the authenticated server-side snapshot.
export async function prepareWizardProvision(form: unknown, snapshot: WizardSnapshot, operationId: string) {
  const validated = validateWizardSelection(form, snapshot);
  if (!validated.ok) throw new Error("Setup choice unavailable");
  const cwd = validated.value.directory.kind === "preset"
    ? await validatePresetDirectory(validated.value.directory.path)
    : await planAutoDirectory(validated.value.directory.root, validated.value.role, operationId);
  const directoryKey = validated.value.directory.kind === "preset" ? validated.value.directory.key : AUTO_DIRECTORY_KEY;
  const {provider,model,thinkingOptionId,modeId} = validated.value;
  return { name: validated.value.role, provider, model, ...(thinkingOptionId?{thinkingOptionId}:{}), ...(modeId?{modeId}:{}), directoryFingerprint: directoryFingerprint(snapshot.directories), directoryKey, cwd };
}

const InputSchema = BotSetupOperationSchema.pick({ id: true, managerAppId: true, managerOwnerOpenId: true,
  managerVerifiedAt: true, formMessageId: true, formChatId: true, name: true, description: true, provider: true, model: true, thinkingOptionId: true, modeId: true, directoryFingerprint: true, directoryKey: true, cwd: true }).strict();
export type ProvisionInput = Pick<BotSetupOperation, "id" | "managerAppId" | "managerOwnerOpenId" | "formMessageId" |
  "managerVerifiedAt" | "formChatId" | "name" | "description" | "provider" | "model" | "thinkingOptionId" | "modeId" | "directoryFingerprint" | "directoryKey" | "cwd">;
export type Acceptance = { kind: "accepted" | "duplicate" | "busy"; operation: BotSetupOperation };

// Call only after authenticating the form, its owner and its trusted snapshot.
// The store serializes the lookup and insert as one durable transaction.
export async function acceptProvision(store: BotOperationsStore, input: ProvisionInput, assertCurrent: () => void = () => {}): Promise<Acceptance> {
  const proposed = BotSetupOperationSchema.parse({ ...InputSchema.parse(input), phase: "starting" });
  let result: Acceptance | undefined;
  await store.update(draft => {
    assertCurrent();
    const operations = Object.values(draft.operations);
    const same = operations.find(op => op.managerAppId === proposed.managerAppId && op.formMessageId === proposed.formMessageId);
    if (same) {
      if (same.managerOwnerOpenId !== proposed.managerOwnerOpenId) throw new Error("Form owner mismatch");
      if (same.formChatId !== proposed.formChatId || same.managerVerifiedAt !== proposed.managerVerifiedAt) throw new Error("Form source mismatch");
      result = { kind: "duplicate", operation: same };
      return;
    }
    const active = operations.find(op => op.phase !== "complete");
    if (active) { result = { kind: "busy", operation: active }; return; }
    if (draft.operations[proposed.id]) throw new Error("Operation ID already exists");
    draft.operations[proposed.id] = proposed;
    result = { kind: "accepted", operation: proposed };
  }, assertCurrent);
  if (!result) throw new Error("Acceptance transaction returned no result");
  return structuredClone(result);
}

// Only the caller that knows no SDK call was issued can release this reservation.
export async function discardUnstartedProvision(store: BotOperationsStore, id: string,
  phase: "starting" | "needs_reconciliation"): Promise<void> {
  await store.update(draft => {
    const operation = draft.operations[id];
    if (operation?.phase === phase && (phase === "starting" || operation.errorCode === "REGISTRATION_PENDING")) {
      delete draft.operations[id];
    }
  });
}
