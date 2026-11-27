import { randomUUID } from "node:crypto";
import { connectLocalDaemon } from "../paseo/daemon.ts";
import { within } from "../paseo/deadline.ts";
import type { ProvisionAgentHost } from "../paseo/provision-agent.ts";
import type { Locale } from "../../shared/settings.ts";
import type { StateStore } from "../store/state-store.ts";
import { BotSetupOperationSchema, type BotOperationsStore, type BotSetupOperation } from "../store/bot-operations.ts";

import { AUTO_DIRECTORY_KEY, validateWizardSelection, type WizardSnapshot } from "../../shared/provision.ts";
import { directoryFingerprint } from "../paseo/provision-agent.ts";
import { planAutoDirectory, validatePresetDirectory } from "../store/provision-directory.ts";

// Feishu deduplicates the UUID for one hour. Leave time for the last POST to arrive.
const WELCOME_WINDOW_MS = 59 * 60_000;
export function welcomeIntent(now: number, welcomeLocale: Locale) {
  return { welcomeUuid: randomUUID(), welcomeStartedAt: new Date(now).toISOString(), welcomeLocale };
}

export function welcomeWindowOpen(op: BotSetupOperation, now: number) {
  const started = Date.parse(op.welcomeStartedAt ?? "");
  return now >= started && now < started + WELCOME_WINDOW_MS;
}

export async function connectProvisionAgent(home: string, signal: AbortSignal) {
  const conn = await connectLocalDaemon(home, { clientId: "feishu-bots:provision", signal });
  const host: ProvisionAgentHost = {
    async read(id) {
      const result = await within(conn.api.agents.ref(id).refresh(), 8000, signal);
      if (!result) return { kind: "absent" };
      const { agent } = result;
      const { operationId, appId, ownerOpenId } = agent.metadata ?? {};
      if (typeof operationId !== "string" || typeof appId !== "string" || typeof ownerOpenId !== "string") {
        return { kind: "unknown" };
      }
      return { kind: "found", agent: {
        id: agent.id, cwd: agent.cwd, background: agent.background === true, archived: !!agent.archivedAt,
        operationId, appId, ownerOpenId,
        config: { provider: agent.provider + "/" + agent.model,
          ...(agent.currentModeId ? { modeId: agent.currentModeId } : {}),
          ...(agent.thinkingOptionId ? { thinkingOptionId: agent.thinkingOptionId } : {}) },
      } };
    },
    async create({ operationId, appId, ownerOpenId, ...request }) {
      await within(conn.api.agents.create({ ...request, metadata: { operationId, appId, ownerOpenId } }), 30_000, signal);
    },
  };
  return { host, close: () => conn.close() };
}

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
    const active = operations.find(op => op.phase !== "complete" && op.phase !== "cancelled" && op.phase !== "expired");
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
