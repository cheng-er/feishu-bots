import type { SendResult } from "../core/types.ts";
import type { messages } from "../i18n.ts";
import type { Binding, PluginState } from "../../shared/state.ts";

// G3's narrow runtime view. It is satisfied by the F7 session snapshot so the transfer
// tool does not depend on the full Feishu channel type.
export type TransferSession =
  | { kind: "stopped" }
  | { kind: "not_configured" }
  | { kind: "unavailable" }
  | { kind: "ready"; appId: string; generation: number; bindings: readonly Binding[] };

export interface TransferStore {
  get(): PluginState;
  update(mutator: (draft: PluginState) => void, beforePublish?: () => void): Promise<PluginState>;
}

// Only the two Paseo operations a transfer needs. The runtime adapter forwards them to
// the live AgentPort; tests replace them with a local fake.
export interface TransferPort {
  snapshot(agentId: string, signal?: AbortSignal): Promise<{ archived: boolean; busy: boolean } | null>;
  // beforeSend runs synchronously in the adapter, immediately before the SDK request.
  // A false result means the caller must not dispatch; "rejected" is a definite host refusal.
  transfer(
    agentId: string,
    text: string,
    requestKey: string,
    sourceAgentId: string,
    beforeSend: () => boolean,
    signal?: AbortSignal,
    onRefusal?: (reason: string) => void,
  ): Promise<TransferSendOutcome>;
}

export type TransferSendOutcome = "accepted" | "duplicate" | "uncertain" | "rejected" | "cancelled_before_send";

export type TransferCardSender = (
  chatId: string, card: object, uuid: string, signal: AbortSignal, beforePost: () => boolean,
) => Promise<SendResult>;

export type TransferTexts = ReturnType<typeof messages>;
