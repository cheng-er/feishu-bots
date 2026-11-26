import { randomBytes } from "node:crypto";
import { WriteChain } from "../store/chain.ts";
import type { StateStore } from "../store/state-store.ts";
import type { NormalizedMessage } from "../core/types.ts";
import { attemptProvisionIdentity, issueProvisionIdentity, recordVerifiedIdentity } from "../core/feishu-identity.ts";
import { hashProvisionIdentity } from "../pairing/identity-code.ts";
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

// The role state is the durable source of truth for both challenge consumption and owner identity.
export function createProvisionVerifier(ports: {
  operations: BotOperationsStore; state: StateStore;
  identity(): { appId: string; openId: string; verifiedAt: string } | null;
  send(owner: string, text: string): Promise<unknown>;
  now?: () => string; code?: () => string;
}) {
  const chain = new WriteChain();
  const now = ports.now ?? (() => new Date().toISOString());
  const code = ports.code ?? (() => randomBytes(12).toString("hex"));
  function current(id: string) {
    const op = ports.operations.get().operations[id];
    if (!op) throw new Error("Provision operation unavailable");
    return op;
  }
  return {
    issue: (id: string) => chain.run(async () => {
      const suffix = code();
      await ports.state.update(draft => {
        const op = current(id);
        if (op.agentOwnerOpenId) throw new Error("Provision verification is already committed");
        const next = issueProvisionIdentity(draft, op, ports.identity(), suffix, now(), hashProvisionIdentity);
        Object.assign(draft, next);
      });
      const op = current(id);
      const identity = ports.identity();
      if (!identity || identity.appId !== op.managerAppId || identity.openId !== op.managerOwnerOpenId ||
          identity.verifiedAt !== op.managerVerifiedAt || op.phase !== "verifying_owner") throw new Error("Manager identity changed");
      await ports.send(identity.openId, `F6-ID ${suffix}`);
    }),
    receive: (id: string, appId: string, message: Pick<NormalizedMessage, "text" | "chatType" | "senderType" | "senderOpenId">) => chain.run(async () => {
      const before = ports.state.get();
      const initial = attemptProvisionIdentity(before, current(id), ports.identity(), appId, message, now(), hashProvisionIdentity);
      if (initial === before) return false;
      let committedIdentity: ReturnType<typeof ports.identity> = null;
      let committedAt = "";
      await ports.operations.update(draft => {
        const op = draft.operations[id];
        const identity = ports.identity();
        const at = now();
        const snapshot = ports.state.get();
        if (!op || op.plannedAgentId || (op.agentOwnerOpenId && op.agentOwnerOpenId !== message.senderOpenId) ||
            attemptProvisionIdentity(snapshot, op, identity, appId, message, at, hashProvisionIdentity) === snapshot) throw new Error("Provision verification changed");
        op.agentOwnerOpenId = message.senderOpenId;
        committedIdentity = identity;
        committedAt = at;
      });
      await ports.state.update(draft => {
        const op = current(id);
        if (op.agentOwnerOpenId !== message.senderOpenId) throw new Error("Provision owner changed");
        const next = attemptProvisionIdentity(draft, op, committedIdentity, appId, message, committedAt, hashProvisionIdentity);
        if (next === draft) throw new Error("Provision challenge changed");
        Object.assign(draft, next);
      });
      return true;
    }),
    recover: (id: string) => chain.run(async () => {
      const op = current(id);
      if (op.phase !== "verifying_owner" || !op.appId || !op.managerVerifiedAt || !op.agentOwnerOpenId || op.plannedAgentId ||
          (op.creatorOpenId && op.creatorOpenId !== op.agentOwnerOpenId)) return false;
      const owner = op.agentOwnerOpenId;
      const appId = op.appId;
      const snapshot = ports.state.get();
      if (snapshot.verifiedFeishuIdentity?.appId === appId && snapshot.verifiedFeishuIdentity.openId === owner && !snapshot.feishuIdentityChallenge) return true;
      if (snapshot.f6AppId !== appId || snapshot.feishuIdentityChallenge?.id !== id || snapshot.verifiedFeishuIdentity) throw new Error("Provision verification requires reconciliation");
      await ports.state.update(draft => {
        const latest = current(id);
        if (latest.phase !== "verifying_owner" || latest.appId !== appId || latest.agentOwnerOpenId !== owner ||
            draft.feishuIdentityChallenge?.id !== id || draft.verifiedFeishuIdentity) throw new Error("Provision recovery changed");
        Object.assign(draft, recordVerifiedIdentity(draft, appId, owner, now()));
      });
      return true;
    }),
    drain: () => chain.drain(),
  };
}
