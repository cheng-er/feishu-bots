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
      async close() { try { await api.dispose(); } finally { await active.close(); } } };
  } catch {
    try { await client?.close(); } finally { throw new UserFacingError("PASEO_UNAVAILABLE"); }
  }
}

// Read each provider's models from the daemon; never derive options from profiles.
export async function readWizardCatalog(home: string, opts?: { signal?: AbortSignal; connect?: typeof connectLocalDaemon }) {
  const conn = await (opts?.connect ?? connectLocalDaemon)(home, { signal: opts?.signal, clientId: "feishu-bots-setup:" + randomUUID() });
  try {
    const snapshot = await within(conn.api.providers.waitForReady({ timeoutMs: 30_000 }), 30_000, opts?.signal);
    const providers = snapshot.entries.filter(entry => entry.enabled && ["ready", "available"].includes(String(entry.status)));
    return await Promise.all(providers.map(async entry => {
      const models = await within(conn.api.providers.listModels(entry.provider), 8_000, opts?.signal);
      if (models.error) throw new Error("Provider models unavailable");
      return { ...entry, modes: entry.modes ?? [], models: models.models };
    }));
  } finally { await conn.close(); }
}
