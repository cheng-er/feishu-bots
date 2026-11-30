import { randomUUID } from "node:crypto";
import { createPaseoApi } from "@getpaseo/client";
import { connectLocalDaemon } from "./daemon.ts";
import type { AgentLiveConfig } from "./daemon.ts";
import { within } from "./deadline.ts";


export type SessionConfig = AgentLiveConfig & { cwd: string };

export interface NewSessionPort {
  readConfig(agentId: string): Promise<SessionConfig | null>;
  create(config: SessionConfig): Promise<string>;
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
    create: input => withConnection(async api => {
      signal?.throwIfAborted();
      const agentId = randomUUID();
      const config = {
        provider: input.provider + "/" + input.model,
        ...(input.modeId ? { modeId: input.modeId } : {}),
        ...(input.thinkingOptionId ? { thinkingOptionId: input.thinkingOptionId } : {}),
      };
      try {
        await within(api.agents.create({ agentId, idempotencyKey: agentId, cwd: input.cwd, background: true, config }), 30000, signal);
      } catch (error) {
        const readback = await within(api.agents.ref(agentId).refresh(), 8000, signal);
        const found = readback?.agent;
        if (!found || found.id !== agentId || found.archivedAt || found.cwd !== input.cwd ||
            found.provider !== input.provider || found.model !== input.model ||
            (config.modeId && found.currentModeId !== config.modeId) ||
            (config.thinkingOptionId && (found.thinkingOptionId ?? found.effectiveThinkingOptionId) !== config.thinkingOptionId)) throw error;
      }
      return agentId;
    }),
  };
}
