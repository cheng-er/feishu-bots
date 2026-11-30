import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { createPaseoApi } from "@getpaseo/client";
import { createHostClient } from "@getpaseo/client/node";
import { UserFacingError } from "../core/errors.ts";
import type { HostUploadResult, PermissionReply } from "../core/types.ts";
import { within } from "./deadline.ts";
import { randomUUID } from "node:crypto";

function localTarget(listen: string) {
  const path = listen.replace(/^(pipe|unix):\/\//, "");
  if (/^\\\\\.\\pipe\\[^\\/][^/]*$/i.test(path)) return "pipe://" + path;
  if (path.startsWith("/") && !path.startsWith("//") && !path.includes("\\") && !listen.startsWith("pipe://")) return "unix://" + path;
  const tcp = /^(?:tcp:\/\/)?(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]|\[::\]):(\d{1,5})$/.exec(listen);
  if (!tcp || Number(tcp[2]) < 1 || Number(tcp[2]) > 65535) throw new UserFacingError("PASEO_UNAVAILABLE");
  const host = tcp[1] === "0.0.0.0" ? "127.0.0.1" : tcp[1] === "[::]" ? "[::1]" : tcp[1];
  return "tcp://" + host + ":" + tcp[2];
}

export async function connectLocalDaemon(home: string, opts?: { connectTimeoutMs?: number; signal?: AbortSignal; clientId?: string }) {
  let client: ReturnType<typeof createHostClient> | undefined;
  try {
    const lock = async () => JSON.parse(await readFile(join(home, "paseo.pid"), "utf8"));
    const first = await lock();
    if (!Number.isSafeInteger(first.pid) || first.pid <= 0) throw new UserFacingError("PASEO_UNAVAILABLE");
    const address = localTarget(first.listen);
    async function localCredential() {
      try {
        const current = await lock();
        if (current.pid === first.pid && current.listen === first.listen) {
          const value = (await readFile(join(home, "local-credential"), "utf8")).trim();
          if (/^[A-Za-z0-9_-]{43}$/.test(value)) return value;
        }
      } catch { /* Return a closed error below for all discovery failures. */ }
      throw new UserFacingError("PASEO_UNAVAILABLE");
    }
    await localCredential();
    const timeout = opts?.connectTimeoutMs ?? 8000;
    const active = createHostClient(address, {
      clientId: opts?.clientId ?? "feishu-bots", clientType: "cli", localCredential, connectTimeoutMs: timeout,
      reconnect: { enabled: true }, logger: { debug() {}, info() {}, warn() {}, error() {} },
    });
    client = active;
    opts?.signal?.throwIfAborted();
    await within(active.connect(), timeout, opts?.signal);
    const api = createPaseoApi(active);
    return { api, connected: () => active.isConnected, receiptsSupported: () => active.getLastServerInfoMessage()?.features?.agentRequestReceipts === true,
      respondAndWait: (agentId: string, requestId: string, response: PermissionReply, timeoutMs: number) =>
        active.respondToPermissionAndWait(agentId, requestId, response, timeoutMs),
      uploadFile: async (input: { fileName: string; mimeType: string; bytes: Uint8Array; requestId?: string }): Promise<HostUploadResult> => {
        try {
          const result = await active.uploadFile(input);
          if (!result) return { kind: "unknown" };
          if (typeof result.error === "string" && result.error.length > 0) return { kind: "failed", error: result.error };
          const file = result.file;
          if (!file || file.type !== "uploaded_file" ||
              typeof file.id !== "string" || typeof file.fileName !== "string" ||
              typeof file.mimeType !== "string" || !Number.isSafeInteger(file.size) ||
              typeof file.path !== "string") {
            return { kind: "unknown" };
          }
          return {
            kind: "uploaded",
            file: { id: file.id, fileName: file.fileName, mimeType: file.mimeType, size: file.size, path: file.path },
          };
        } catch {
          return { kind: "unknown" };
        }
      },
      cancelAgent: (agentId: string) => active.cancelAgent(agentId),
      supportsAgentConfigApply: () => active.getLastServerInfoMessage()?.features?.agentConfigApply === true,
      readAgentConfig: async (agentId: string): Promise<AgentLiveConfig | null> => {
        const snapshot = await within(api.agents.ref(agentId).refresh(), 8000, opts?.signal);
        const agent = snapshot?.agent;
        if (!agent) return null;
        return {
          provider: agent.provider,
          model: agent.model ?? null,
          thinkingOptionId: agent.thinkingOptionId ?? agent.effectiveThinkingOptionId ?? null,
          modeId: agent.currentModeId ?? null,
          archived: Boolean(agent.archivedAt),
        };
      },
      applyAgentConfig: (agentId: string, config: AgentConfigUpdate) => active.applyAgentConfig(agentId, config),
      setAgentModel: (agentId: string, modelId: string | null) => active.setAgentModel(agentId, modelId),
      setAgentThinkingOption: (agentId: string, thinkingOptionId: string | null) =>
        active.setAgentThinkingOption(agentId, thinkingOptionId),
      setAgentMode: (agentId: string, modeId: string) => active.setAgentMode(agentId, modeId),
      async close() { try { await api.dispose(); } finally { await active.close(); } } };
  } catch {
    try { await client?.close(); } finally { throw new UserFacingError("PASEO_UNAVAILABLE"); }
  }
}

// Providers a Feishu bot may run on (user decision 2026-11-29): GPT via codex, Gemini via antigravity,
// and terminal Claude. Paseo's built-in claude provider is never offered, even when enabled.
export const BOT_PROVIDER_ALLOWLIST: readonly string[] = ["codex", "antigravity", "terminal-claude"];

export function isBotProviderAllowed(provider: string): boolean {
  return BOT_PROVIDER_ALLOWLIST.includes(provider);
}

// Read each provider's models from the daemon; never derive options from profiles.
export async function readWizardCatalog(home: string, opts?: { signal?: AbortSignal; connect?: typeof connectLocalDaemon }) {
  const conn = await (opts?.connect ?? connectLocalDaemon)(home, { signal: opts?.signal, clientId: "feishu-bots-setup:" + randomUUID() });
  try {
    const snapshot = await within(conn.api.providers.waitForReady({ timeoutMs: 30_000 }), 30_000, opts?.signal);
    const providers = snapshot.entries.filter(entry =>
      entry.enabled && ["ready", "available"].includes(String(entry.status)) && isBotProviderAllowed(String(entry.provider)));
    return await Promise.all(providers.map(async entry => {
      const models = await within(conn.api.providers.listModels(entry.provider), 8_000, opts?.signal);
      if (models.error) throw new Error("Provider models unavailable");
      return { ...entry, modes: entry.modes ?? [], models: models.models };
    }));
  } finally { await conn.close(); }
}

export type AgentLiveConfig = {
  provider: string;
  model: string | null;
  thinkingOptionId: string | null;
  modeId: string | null;
  archived: boolean;
};

export type AgentConfigUpdate = {
  modelId?: string | null;
  thinkingOptionId?: string | null;
  modeId?: string;
};

export interface BotSettingsDaemonPort {
  readCatalog(): Promise<unknown>;
  readConfig(agentId: string): Promise<AgentLiveConfig | null>;
  supportsAgentConfigApply(): boolean;
  applyAgentConfig(agentId: string, config: AgentConfigUpdate): Promise<unknown>;
  setAgentModel(agentId: string, modelId: string | null): Promise<void>;
  setAgentThinkingOption(agentId: string, thinkingOptionId: string | null): Promise<unknown>;
  setAgentMode(agentId: string, modeId: string): Promise<unknown>;
  /** Optional single-connection execution so live daemon checks features on the connected client. */
  withConnection?<T>(work: (port: Omit<BotSettingsDaemonPort, "readCatalog" | "withConnection">) => Promise<T>): Promise<T>;
}

export function createDaemonBotSettingsPort(
  home: string,
  opts?: { signal?: AbortSignal; connect?: typeof connectLocalDaemon },
): BotSettingsDaemonPort {
  const open = () => (opts?.connect ?? connectLocalDaemon)(home, {
    signal: opts?.signal,
    clientId: "feishu-bots-settings:" + randomUUID(),
  });
  const withConnection = async <T>(
    work: (port: Omit<BotSettingsDaemonPort, "readCatalog" | "withConnection">) => Promise<T>,
  ): Promise<T> => {
    const conn = await open();
    try {
      return await work({
        readConfig: agentId => conn.readAgentConfig(agentId),
        supportsAgentConfigApply: () => conn.supportsAgentConfigApply(),
        applyAgentConfig: (agentId, config) => conn.applyAgentConfig(agentId, config),
        setAgentModel: (agentId, modelId) => conn.setAgentModel(agentId, modelId),
        setAgentThinkingOption: (agentId, thinkingId) => conn.setAgentThinkingOption(agentId, thinkingId),
        setAgentMode: (agentId, modeId) => conn.setAgentMode(agentId, modeId),
      });
    } finally {
      await conn.close();
    }
  };
  return {
    readCatalog: () => readWizardCatalog(home, opts),
    readConfig: agentId => withConnection(p => p.readConfig(agentId)),
    supportsAgentConfigApply: () => false,
    applyAgentConfig: (agentId, config) => withConnection(p => p.applyAgentConfig(agentId, config)),
    setAgentModel: (agentId, modelId) => withConnection(p => p.setAgentModel(agentId, modelId)),
    setAgentThinkingOption: (agentId, thinkingId) => withConnection(p => p.setAgentThinkingOption(agentId, thinkingId)),
    setAgentMode: (agentId, modeId) => withConnection(p => p.setAgentMode(agentId, modeId)),
    withConnection,
  };
}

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
