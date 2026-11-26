import type { StateStore } from "../store/state-store.ts";
import { BotSetupOperationSchema, type BotOperationsStore, type BotSetupOperation } from "../store/bot-operations.ts";

import { AUTO_DIRECTORY_KEY, createSetupSnapshot, validateSetupForm } from "../../shared/provision.ts";
import { directoryFingerprint, mapProfile, profileFingerprint } from "../paseo/provision-agent.ts";
import { planAutoDirectory, validatePresetDirectory } from "../store/provision-directory.ts";

// Invoke before durable acceptance, using the authenticated server-side snapshot.
export async function prepareProvision(form: unknown, saved: unknown, profiles: unknown, directories: unknown, operationId: string) {
  const validated = validateSetupForm(form, saved, profiles, directories);
  if (!validated.ok) throw new Error(`Setup form ${validated.reason}`);
  const snapshot = createSetupSnapshot(profiles, directories);
  const profile = snapshot.profiles.find(item => item.id === validated.value.profileId);
  if (!profile) throw new Error("Profile unavailable");
  mapProfile(profile.config);
  const cwd = validated.value.directory.kind === "preset"
    ? await validatePresetDirectory(validated.value.directory.path)
    : await planAutoDirectory(validated.value.directory.root, validated.value.role, operationId);
  const directoryKey = validated.value.directory.kind === "preset" ? validated.value.directory.key : AUTO_DIRECTORY_KEY;
  return { name: validated.value.role, profileId: profile.id, profileFingerprint: profileFingerprint(profile.config), directoryFingerprint: directoryFingerprint(directories), directoryKey, cwd };
}

const InputSchema = BotSetupOperationSchema.pick({ id: true, managerAppId: true, managerOwnerOpenId: true,
  managerVerifiedAt: true, formMessageId: true, formChatId: true, name: true, description: true, profileId: true, profileFingerprint: true, directoryFingerprint: true, directoryKey: true, cwd: true }).strict();
export type ProvisionInput = Pick<BotSetupOperation, "id" | "managerAppId" | "managerOwnerOpenId" | "formMessageId" |
  "managerVerifiedAt" | "formChatId" | "name" | "description" | "profileId" | "profileFingerprint" | "directoryFingerprint" | "directoryKey" | "cwd">;
export type Acceptance = { kind: "accepted" | "duplicate" | "busy"; operation: BotSetupOperation };

// Call only after authenticating the form, its owner and its trusted snapshot.
// The store serializes the lookup and insert as one durable transaction.
export async function acceptProvision(store: BotOperationsStore, input: ProvisionInput): Promise<Acceptance> {
  const proposed = BotSetupOperationSchema.parse({ ...InputSchema.parse(input), phase: "starting" });
  let result: Acceptance | undefined;
  await store.update(draft => {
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
  });
  if (!result) throw new Error("Acceptance transaction returned no result");
  return structuredClone(result);
}

export async function bindProvisionOwner(operations: BotOperationsStore, state: StateStore, id: string, now: string, active: () => boolean = () => true, cancelled: () => boolean = () => false) {
  const stopped = new Error("Provision binding stopped");
  let binding = false;
  try {
    await state.update(draft => {
      if (cancelled()) throw stopped;
      if (!active()) return;
      const op = operations.get().operations[id];
      if (!op || op.phase !== "verifying_owner" || !op.appId || !op.creatorOpenId || op.agentOwnerOpenId !== op.creatorOpenId || op.plannedAgentId) throw new Error("Provision owner requires reconciliation");
      if (draft.f6AppId && draft.f6AppId !== op.appId) throw new Error("Provision app mismatch");
      if (draft.verifiedFeishuIdentity) {
        if (draft.verifiedFeishuIdentity.appId !== op.appId || draft.verifiedFeishuIdentity.openId !== op.creatorOpenId) throw new Error("Provision owner mismatch");
        return;
      }
      binding = true;
      draft.f6AppId = op.appId;
      draft.verifiedFeishuIdentity = { appId: op.appId, openId: op.creatorOpenId, verifiedAt: now };
      draft.feishuIdentityChallenge = null;
    }, () => {
      if (cancelled() || (binding && !active())) throw stopped;
    });
  } catch (error) {
    if (error !== stopped) throw error;
  }
}
