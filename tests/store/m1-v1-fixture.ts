import { PluginStateSchema } from "../../shared/state.ts";

export function fullV1Fixture() {
  const time = "2026-01-01T00:00:00Z";
  const uuid = "11111111-1111-4111-8111-111111111111";
  return PluginStateSchema.parse({
    version: 1,
    bindings: [{ chatId: "chat", agentId: "agent", ownerOpenId: "owner", boundAt: time }],
    seen: ["message-key"],
    jobs: [{ id: "request-key", chatId: "chat", agentId: "agent", text: "fixture", createdAt: time, dispatch: "sent", after: null, reply: null }],
    approvals: [{ id: "approval", jobId: "request-key", chatId: "chat", agentId: "agent", requestId: "permission-key", kind: "tool", title: "fixture", body: "fixture", choices: [], nonce: "a".repeat(32), state: "open", chosen: null, note: null, messageId: "approval-message", attempts: 0, nextAt: time, createdAt: time }],
    f6AppId: "cli_legacy", verifiedFeishuIdentity: { appId: "cli_legacy", openId: "owner", verifiedAt: time },
    groupCreations: [{ id: uuid, uuid, appId: "cli_legacy", agentId: "f6-agent", openId: "owner", name: "fixture", chatId: null, external: null, state: "creating", code: null, createdAt: time, updatedAt: time, revision: 1, createAttempts: 0, retryNotBefore: null }],
    gCardData: [{ appId: "cli_legacy", templateId: "coding.task", instanceKey: "task", agentId: "agent", chatId: "chat", boundAt: time, revision: 1, terminal: false, views: [{ key: "main", sections: [{ key: "items", items: ["fixture"] }] }], expiresAt: time, updatedAt: time }],
    stopRequests: [{ appId: "cli_legacy", messageId: "stop-key", createdAt: time }],
  });
}
