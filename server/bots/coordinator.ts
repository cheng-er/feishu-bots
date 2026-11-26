import { createHash } from "node:crypto";
import { once } from "node:events";
import { realpath } from "node:fs/promises";
import { createServer } from "node:net";
import { UserFacingError } from "../core/errors.ts";
import { createRoleRuntime, type createRuntime, type RoleRuntimeDependencies } from "../runtime.ts";
import { AgentOwnership, BotCatalogStore, loadStartup } from "../store/bot-catalog.ts";
import { BotOperationsStore } from "../store/bot-operations.ts";
import { WriteChain } from "../store/chain.ts";
import { assembleStorage, ensureDir } from "../store/paths.ts";
import { StoreCorruptError } from "../store/files.ts";
import { ManagementService, type ManagementRuntime } from "./management.ts";
import { wait } from "../paseo/deadline.ts";
import { logDiagnostic } from "../diag/log.ts";

type Release = () => Promise<void>;
type Storage = ReturnType<typeof assembleStorage>;
type CoordinatorDeps = Parameters<typeof createRuntime>[0] & Omit<RoleRuntimeDependencies, "claimApplication">;

export async function claimBotLease(key: string): Promise<Release> {
  const hash = createHash("sha256").update(key).digest("hex");
  const server = createServer(socket => socket.destroy());
  // An OS listener is released on process exit even if the plugin crashes.
  // Windows and Linux provide separate local namespaces without port collisions.
  const name = "paseo-feishu-" + hash;
  const address = process.platform === "win32" ? { path: "\\\\.\\pipe\\" + name }
    : process.platform === "linux" ? { path: "\0" + name }
    : { host: "127.0.0.1", port: 30000 + parseInt(hash.slice(0, 8), 16) % 19000 };
  const ready = once(server, "listening");
  server.listen({ ...address, exclusive: true });
  await ready;
  server.unref();
  let closing: Promise<void> | undefined;
  return () => closing ??= new Promise<void>((resolve, reject) => {
    server.close(error => error ? reject(error) : resolve());
  });
}

export function createBotCoordinator(deps: CoordinatorDeps, buildLegacy: typeof createRuntime) {
  const claimApplication = deps.claimApplication ?? (appId => claimBotLease("app:" + appId.toLowerCase()));
  const now = deps.clock ? () => Date.parse(deps.clock!.now()) : Date.now;
  const catalog = new BotCatalogStore({ root: deps.root });
  const operations = new BotOperationsStore({ root: deps.root });
  const roles = new Map<string, { connection: ReturnType<typeof createRoleRuntime>; actions: WriteChain }>();
  let releaseRoot: Release | undefined;
  let legacyStorage: Storage | undefined;
  let startupResult: Awaited<ReturnType<typeof loadStartup>> | undefined;
  let managementService: ManagementService | undefined;
  let preparation: Promise<Awaited<ReturnType<typeof loadStartup>>> | undefined;
  let disposed = false;
  let disposal: Promise<void> | undefined;
  let retirement: Promise<void> | undefined;
  let previousCleanup: Promise<void> | undefined;

  async function initialize() {
    await ensureDir(deps.root);
    const canonical = await realpath(deps.root);
    releaseRoot = await claimBotLease("root:" + (process.platform === "win32" ? canonical.toLowerCase() : canonical));
    const result = startupResult = await loadStartup(deps.root, now).catch(async error => {
      await releaseRoot?.();
      releaseRoot = undefined;
      throw error;
    });
    legacyStorage = result.legacy;
    if (result.managementAvailable) await catalog.load();
    let operationsLoaded = false;
    try {
      await operations.load();
      operationsLoaded = true;
    } catch (error) {
      if (!(error instanceof StoreCorruptError) &&
          !(error instanceof Error && "code" in error && typeof error.code === "string")) throw error;
      result.managementAvailable = false;
      for (const appId of Object.keys(result.ready)) {
        result.repair[appId] = "operations";
        delete result.ready[appId];
      }
    }
    const ownership = new AgentOwnership({ catalog, operations, legacy: legacyStorage.state, now },
      () => result.managementAvailable ? catalog.get().apps : result.ready,
      () => operationsLoaded ? operations.get() : { version: 1, operations: {} });
    if (disposed) return result;
    for (const role of Object.values(result.ready)) {
      const storage = assembleStorage(deps.root, role.appId);
      roles.set(role.appId, { connection: createRoleRuntime(role, storage, { ...deps, claimApplication }), actions: new WriteChain() });
    }
    if (result.managementAvailable) {
      const role = (appId: string) => {
        const entry = roles.get(appId);
        if (!entry) throw new Error("Role unavailable");
        return entry;
      };
      const adapter: ManagementRuntime = {
        isActive: () => !disposed,
        authorize: async context => {
          const identity = legacyStorage!.state.get().verifiedFeishuIdentity;
          return !disposed && context.privateChat && !!identity?.verifiedAt && identity.appId === context.managerAppId && identity.openId === context.ownerOpenId && (context.verifiedAt === undefined || identity.verifiedAt === context.verifiedAt);
        },
        status: async appId => {
          const connection = status(appId);
          if (connection && "repair" in connection && connection.repair) return "repair";
          if (connection?.connection === "ready" && "mode" in connection && connection.mode !== "verified") return "repair";
          return connection?.connection === "ready" ? "online" : "error";
        },
        profileName: id => legacy.profileName(id),
        inFlightTasks: appId => role(appId).connection.inFlightTasks(),
        stopInFlight: (appId, tasks) => role(appId).connection.stopInFlight(tasks),
        validateEnable: async appId => {
          const item = catalog.get().apps[appId];
          if (!item || !item.target || result.repair[appId]) throw new Error("Role requires repair");
          await role(appId).connection.validateEnable();
        },
        start: async appId => {
          const connection = role(appId).connection;
          await connection.start();
          const deadline = Date.now() + 30_000;
          while (connection.status().connection === "connecting" && Date.now() < deadline && !disposed) await wait(100);
          if (connection.status().connection !== "ready") throw new Error("Role connection unavailable");
        },
        stop: appId => role(appId).connection.stop(),
        retire: async appId => { await role(appId).connection.dispose(); },
        forget: async appId => { roles.delete(appId); },
        withQuiesced: (appId, work) => {
          const entry = roles.get(appId);
          if (!entry && !catalog.get().apps[appId]) return work();
          if (!entry) throw new Error("Role unavailable");
          return entry.actions.run(() => entry.connection.withQuiesced(work));
        },
      };
      managementService = new ManagementService({ root: deps.root, catalog, ownership, runtime: adapter });
      try {
        await managementService.load();
        await managementService.recover();
      } catch (error) {
        result.managementAvailable = false;
        logDiagnostic(error instanceof StoreCorruptError ? "STORE_CORRUPT" : "INTERNAL", { operation: "bots.managementRecovery" });
        // Keep the service for disposal if closing itself fails.
        try { await managementService.close(); managementService = undefined; }
        catch { logDiagnostic("INTERNAL", { operation: "bots.managementClose" }); }
      }
    }
    return result;
  }

  const prepare = () => preparation ??= initialize();
  const legacy = buildLegacy({ ...deps, prepareStorage: async () => (await prepare()).legacy, claimApplication,
    managementService: () => managementService });

  let starting: Promise<void> | undefined;
  async function startAll() {
    if (disposed) throw new UserFacingError("STOPPED");
    const startup = legacy.start();
    const result = await prepare();
    await Promise.all([startup, ...[...roles].map(([appId, app]) => app.actions.run(async () => {
      const role = result.managementAvailable ? catalog.get().apps[appId] : result.ready[appId];
      if (!disposed && role.enabled) await app.connection.start();
    }))]);
  }

  function status(appId: string) {
    const repair = startupResult?.repair[appId];
    if (repair) return { appId, connection: "failed", repair };
    const compat = legacy.connectionStatus?.();
    if (compat?.appId === appId) return { ...compat, code: legacy.status().code };
    return roles.get(appId)?.connection.status();
  }

  async function setEnabled(appId: string, enabled: boolean) {
    if (disposed) throw new UserFacingError("STOPPED");
    const startup = await prepare();
    const app = roles.get(appId);
    if (!app || !startup.managementAvailable) throw new UserFacingError("STOPPED");
    await app.actions.run(async () => {
      if (disposed) throw new UserFacingError("STOPPED");
      await catalog.update(draft => { draft.apps[appId].enabled = enabled; });
      if (disposed) return;
      if (enabled) await app.connection.start();
      else await app.connection.stop();
    });
  }

  function dispose() {
    disposed = true;
    if (disposal) return disposal;
    const completing = retirement ??= (async () => {
      await preparation?.catch(() => {});
      // A failed branch can settle before another branch. Do not run any
      // cleanup twice until every branch from the preceding attempt settles.
      await previousCleanup;
      const branches = [managementService?.close(), legacy.dispose(), ...[...roles.values()].map(async app => {
        await app.connection.stop();
        await app.actions.drain();
        await app.connection.dispose();
      })];
      const settlement = Promise.allSettled(branches).then(results => {
        const failures = results.filter(result => result.status === "rejected").length;
        if (failures) logDiagnostic("INTERNAL", { operation: "bots.cleanupBranches", failures });
      });
      previousCleanup = settlement;
      await Promise.all(branches);
      await settlement;
      if (previousCleanup === settlement) previousCleanup = undefined;
      await Promise.all([catalog.drain(), operations.drain(), legacyStorage?.drain()]);
      await Promise.all([catalog.close(), operations.close(), legacyStorage?.close()]);
      await releaseRoot?.();
    })().catch(error => { retirement = undefined; disposal = undefined; logDiagnostic("INTERNAL", { operation: "bots.retire" }); throw error; });
    // Keep the root/application leases until every old writer and socket has
    // actually retired, even when the host's cleanup deadline has elapsed.
    const timeout = Symbol("cleanup-timeout");
    let timer: ReturnType<typeof setTimeout> | undefined;
    const budget = new Promise<typeof timeout>(resolve => { timer = setTimeout(() => resolve(timeout), 1700); });
    return disposal = (async () => {
      try {
        if (await Promise.race([completing, budget]) === timeout) logDiagnostic("INTERNAL", { operation: "bots.disposeTimeout" });
      } finally { if (timer) clearTimeout(timer); }
    })().catch(error => { disposal = undefined; throw error; });
  }

  return { legacy, start: () => starting ??= startAll(), status, setEnabled, dispose,
    async management() { await prepare(); if (!managementService || disposed || !startupResult?.managementAvailable) throw new UserFacingError("STOPPED"); return managementService; },
    managementAvailable: () => startupResult?.managementAvailable === true };
}
