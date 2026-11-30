import { randomUUID } from "node:crypto";
import { createPaseoApi } from "@getpaseo/client";
import { connectLocalDaemon } from "./daemon.ts";
import type { AgentLiveConfig } from "./daemon.ts";
import { within } from "./deadline.ts";
import type { AgentPort } from "./agents.ts";
import { messages } from "../i18n.ts";

export type SessionConfig = AgentLiveConfig & { cwd: string };

export interface NewSessionPort {
  readConfig(agentId: string): Promise<SessionConfig | null>;
  create(config: SessionConfig, summary?: string): Promise<string>;
}

export function createDaemonNewSessionPort(home: string, signal?: AbortSignal): NewSessionPort {
  const withConnection = async <T>(work: (api: ReturnType<typeof createPaseoApi>) => Promise<T>): Promise<T> => {
    const conn = await connectLocalDaemon(home, { signal, clientId: "feishu-bots-new-session:" + randomUUID() });
    try {
      return await work(conn.api);
    } finally {
      await conn.close();
    }
  };
  return {
    readConfig: agentId => withConnection(async api => {
      const result = await within(api.agents.ref(agentId).refresh(), 8000, signal);
      if (!result) return null;
      const agent = result.agent;
      return {
        provider: agent.provider, model: agent.model ?? null, cwd: agent.cwd,
        thinkingOptionId: agent.thinkingOptionId ?? agent.effectiveThinkingOptionId ?? null,
        modeId: agent.currentModeId ?? null, archived: !!agent.archivedAt,
      };
    }),
    create: (input, summary) => withConnection(async api => {
      signal?.throwIfAborted();
      const agentId = randomUUID();
      const config = {
        provider: input.provider + "/" + input.model,
        ...(input.modeId ? { modeId: input.modeId } : {}),
        ...(input.thinkingOptionId ? { thinkingOptionId: input.thinkingOptionId } : {}),
      };
      try {
        await within(api.agents.create({ agentId, idempotencyKey: agentId, cwd: input.cwd, background: true, config, ...(summary ? { prompt: summary, clientMessageId: agentId } : {}) }), 30000, signal);
      } catch (error) {
        const readback = await within(api.agents.ref(agentId).refresh(), 8000, signal);
        const found = readback?.agent;
        if (summary && found) {
          const page = await within(api.agents.ref(agentId).timeline.refetch({ direction: "tail", projection: "canonical", limit: 80 }), 8000, signal);
          if (!page.entries.some(({ item }) => item.type === "user_message" &&
            (item.clientMessageId === agentId || item.messageId === agentId))) throw error;
        }
        if (!found || found.id !== agentId || found.archivedAt || found.cwd !== input.cwd ||
            found.provider !== input.provider || found.model !== input.model ||
            (config.modeId && found.currentModeId !== config.modeId) ||
            (config.thinkingOptionId && (found.thinkingOptionId ?? found.effectiveThinkingOptionId) !== config.thinkingOptionId)) throw error;
      }
      return agentId;
    }),
  };
}

export async function summarizeSession(
  agent: Pick<AgentPort, "snapshot" | "tail" | "send" | "finalReply">, agentId: string, signal: AbortSignal,
): Promise<string | undefined> {
  const timeoutMs = 180_000;
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
  const requestId = randomUUID();
  const collect = async () => {
    const snapshot = await agent.snapshot(agentId, deadline);
    if (!snapshot || snapshot.archived || snapshot.busy) return;
    const cursor = await agent.tail(agentId, deadline);
    const sent = await agent.send(agentId, messages("zh-CN").newSessionSummaryPrompt, requestId, deadline, undefined, "queue");
    if (sent === "uncertain") return;
    const result = await agent.finalReply(agentId, cursor, requestId, timeoutMs, deadline);
    if (result.kind === "reply") return Array.from(result.text.trim()).slice(0, 300).join("") || undefined;
  };
  return within(collect(), timeoutMs, deadline);
}
