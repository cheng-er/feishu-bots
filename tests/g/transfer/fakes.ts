import type { SendResult } from "../../../server/core/types.ts";
import { UserFacingError } from "../../../server/core/errors.ts";
import type { TransferPort, TransferSession, TransferStore } from "../../../server/transfer/types.ts";
import { emptyState, type PluginState } from "../../../shared/state.ts";

export const APP = "cli_transfer1";
export const OTHER_APP = "cli_transfer2";
export const QUESTION = { agentId: "agent-question", chatId: "oc_question", boundAt: "2026-01-01T00:00:00.000Z" };
export const ASSISTANT = { agentId: "agent-assistant", chatId: "oc_assistant", boundAt: "2026-01-01T00:00:00.000Z" };
export const REQUEST_ID = "20000000-0000-4000-8000-000000000001";

export const declaration = {
  version: 1 as const,
  appId: APP,
  bindings: [
    { bindingId: "question", ...QUESTION },
    { bindingId: "assistant", ...ASSISTANT },
  ],
  roleSlots: [
    { slotId: "question", agentId: "agent-question", displayName: "问答", allowFollow: false },
    { slotId: "assistant", agentId: "agent-assistant", displayName: "助理", allowFollow: false },
    { slotId: "coding", agentId: "agent-coding", displayName: "编码", allowFollow: false },
  ],
  capabilities: [
    { bindingId: "question", capability: "transfer" as const },
    { bindingId: "assistant", capability: "transfer" as const },
  ],
  routes: [
    { routeId: "to-assistant", sourceBindingId: "question", targetSlotId: "assistant" },
    { routeId: "to-coding", sourceBindingId: "assistant", targetSlotId: "coding" },
    { routeId: "q-to-coding", sourceBindingId: "question", targetSlotId: "coding" },
    { routeId: "to-question", sourceBindingId: "question", targetSlotId: "question" },
  ],
  producers: [],
};

export function ready(
  bindings: readonly { agentId: string; chatId: string; boundAt: string }[] = [QUESTION, ASSISTANT],
  appId = APP,
  generation = 1,
): TransferSession {
  return { kind: "ready", appId, generation, bindings };
}

export function requestId(n: number): string {
  return "30000000-0000-4000-8000-" + n.toString(16).padStart(12, "0");
}

export function record(n: number, state: Record<string, unknown>, scope: Record<string, unknown> = {}) {
  return {
    scope: {
      agentId: QUESTION.agentId, chatId: QUESTION.chatId, boundAt: QUESTION.boundAt,
      appId: APP, operation: "transfer", requestId: requestId(n), ...scope,
    },
    fingerprint: "a".repeat(64),
    state,
  };
}

export class MemoryStore implements TransferStore {
  state: PluginState;
  readonly updates: PluginState[] = [];
  updateCount = 0;
  failAt = 0;
  failValue: unknown;
  hasFailValue = false;
  readError?: Error;
  beforePublish?: () => void;

  constructor(seed: Partial<PluginState> = {}) {
    this.state = { ...emptyState(), ...seed };
  }

  get(): PluginState {
    if (this.readError) throw this.readError;
    return structuredClone(this.state);
  }

  async update(mutator: (draft: PluginState) => void, guard?: () => void): Promise<PluginState> {
    this.updateCount++;
    if (this.failAt === this.updateCount) {
      throw this.hasFailValue ? this.failValue : new Error("fixture store failure");
    }
    const draft = structuredClone(this.state);
    mutator(draft);
    this.beforePublish?.();
    guard?.();
    this.state = draft;
    this.updates.push(structuredClone(draft));
    return this.get();
  }
}

export type SendCall = { agentId: string; text: string; key: string; sourceAgentId: string };

export class FakeTransferPort implements TransferPort {
  readonly snapshots = new Map<string, { archived: boolean; busy: boolean } | null>();
  readonly sends: SendCall[] = [];
  outcome: "accepted" | "duplicate" | "uncertain" = "accepted";
  snapshotError: unknown;
  hasSnapshotError = false;
  throwValue: unknown;
  hasThrow = false;
  gate?: Promise<void>;
  entered?: () => void;
  snapshotEntered?: () => void;

  async snapshot(agentId: string): Promise<{ archived: boolean; busy: boolean } | null> {
    this.snapshotEntered?.();
    if (this.hasSnapshotError) throw this.snapshotError;
    if (this.snapshots.has(agentId)) return this.snapshots.get(agentId)!;
    return { archived: false, busy: false };
  }

  async transfer(agentId: string, text: string, key: string, sourceAgentId: string,
    beforeSend?: () => boolean, signal?: AbortSignal): Promise<"accepted" | "duplicate" | "uncertain" | "rejected" | "cancelled_before_send"> {
    if (signal?.aborted) return "cancelled_before_send";
    if (beforeSend && !beforeSend()) return "cancelled_before_send";
    this.sends.push({ agentId, text, key, sourceAgentId });
    this.entered?.();
    if (this.gate) await this.gate;
    if (this.hasThrow) throw this.throwValue;
    return this.outcome;
  }
}

export type CardCall = { chatId: string; card: unknown; uuid: string };

export class FakeCards {
  readonly sent: CardCall[] = [];
  result: SendResult = { kind: "sent", messageId: "om_transfer_card" };
  throwValue: unknown;
  hasThrow = false;

  send = async (chatId: string, card: object, uuid: string, _signal?: AbortSignal,
    beforePost?: () => boolean): Promise<SendResult> => {
    if (beforePost && !beforePost()) throw new UserFacingError("STOPPED");
    this.sent.push({ chatId, card, uuid });
    if (this.hasThrow) throw this.throwValue;
    return this.result;
  };
}
