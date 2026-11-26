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
import { bindProvisionOwner } from "./provision.ts";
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
  const roles = new Map<string, { connection: ReturnType<typeof createRoleRuntime>; actions: WriteChain; storage: Storage }>();
  const provisioning = new WriteChain();
  let provisioningTimer: ReturnType<typeof setInterval> | undefined;
  let releaseRoot: Release | undefined;
  let legacyStorage: Storage | undefined;
  let startupResult: Awaited<ReturnType<typeof loadStartup>> | undefined;
  let preparation: Promise<Awaited<ReturnType<typeof loadStartup>>> | undefined;
  let disposed = false;
  let disposal: Promise<void> | undefined;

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
    if (operationsLoaded) {
      for (const op of Object.values(operations.get().operations)) {
        if (op.phase === "verifying_owner" && op.appId && result.ready[op.appId]?.target) {
          result.repair[op.appId] = "identity";
          delete result.ready[op.appId];
        }
      }
    }
    new AgentOwnership({ catalog, operations, legacy: legacyStorage.state, now },
      () => result.managementAvailable ? catalog.get().apps : result.ready,
      () => operationsLoaded ? operations.get() : { version: 1, operations: {} });
    if (disposed) return result;
    for (const role of Object.values(result.ready)) {
      const storage = assembleStorage(deps.root, role.appId);
      addRole(role, storage);
    }
    return result;
  }

  const prepare = () => preparation ??= initialize();
  const legacy = buildLegacy({ ...deps, prepareStorage: async () => (await prepare()).legacy, claimApplication });

  function managerIdentity() {
    if (!legacyStorage || legacy.status().state !== "running" || legacy.connectionStatus()?.connection !== "ready") return null;
    const identity = legacyStorage.state.get().verifiedFeishuIdentity;
    return identity?.appId === legacy.connectionStatus()?.appId ? identity : null;
  }

  function addRole(role: Parameters<typeof createRoleRuntime>[0], storage: Storage) {
    const connection = createRoleRuntime(role, storage, { ...deps, claimApplication });
    roles.set(role.appId, { connection, storage, actions: new WriteChain() });
  }

  function refreshProvisioning() {
    return provisioning.run(async () => {
      const startup = await prepare();
      if (disposed || !startup.managementAvailable) return;
      const manager = managerIdentity();
      if (!manager) return;
      for (const op of Object.values(operations.get().operations)) {
        if (op.phase !== "verifying_owner" || !op.appId || !op.managerVerifiedAt || op.managerAppId !== manager.appId ||
            op.managerOwnerOpenId !== manager.openId || op.managerVerifiedAt !== manager.verifiedAt) continue;
        if (op.appId.toLowerCase() === manager.appId.toLowerCase()) throw new Error("Provision app conflicts with manager");
        const duplicates = Object.values(operations.get().operations).filter(row => row.appId?.toLowerCase() === op.appId!.toLowerCase() && row.phase === "verifying_owner");
        if (duplicates.length !== 1) throw new Error("Provision app has conflicting operations");
        let role = catalog.get().apps[op.appId];
        if (!role) {
          const appId = op.appId;
          await catalog.update(draft => {
            if (disposed) return;
            if (Object.keys(draft.apps).some(id => id.toLowerCase() === appId.toLowerCase())) throw new Error("Provision app conflicts with catalog");
            draft.apps[appId] = { appId, name: op.name, description: op.description, origin: "register", enabled: true,
              managedBy: { appId: op.managerAppId, openId: op.managerOwnerOpenId }, target: null };
          });
          if (disposed) return;
          role = catalog.get().apps[appId];
        }
        if (role.origin !== "register" || role.target || role.managedBy.appId !== op.managerAppId ||
            role.managedBy.openId !== op.managerOwnerOpenId) throw new Error("Provision catalog ownership mismatch");
        let app = roles.get(op.appId);
        if (!app) {
          const storage = legacy.takeProvisionStorage(op.appId) ?? assembleStorage(deps.root, op.appId);
          addRole(role, storage);
          app = roles.get(op.appId)!;
        }
        if (!role.enabled || !op.creatorOpenId || op.agentOwnerOpenId !== op.creatorOpenId) continue;
        await app.storage.state.load();
        if (disposed) return;
        await bindProvisionOwner(operations, app.storage.state, op.id, deps.clock ? deps.clock.now() : new Date().toISOString(), () => !disposed && managerIdentity()?.verifiedAt === op.managerVerifiedAt && managerIdentity()?.openId === op.managerOwnerOpenId);
        if (disposed) return;
        await app.actions.run(() => app!.connection.start());
        if (disposed) return;
      }
    });
  }

  let starting: Promise<void> | undefined;
  async function startAll() {
    if (disposed) throw new UserFacingError("STOPPED");
    const startup = legacy.start();
    const result = await prepare();
    await Promise.all([startup, ...[...roles].map(([appId, app]) => app.actions.run(async () => {
      const role = result.managementAvailable ? catalog.get().apps[appId] : result.ready[appId];
      if (!disposed && role.enabled) await app.connection.start();
    }))]);
    try { await refreshProvisioning(); }
    catch { logDiagnostic("INTERNAL", { operation: "bot.verifyProvision" }); }
    if (disposed) return;
    provisioningTimer = setInterval(() => { void refreshProvisioning().catch(() => logDiagnostic("INTERNAL", { operation: "bot.verifyProvision" })); }, 5000);
    provisioningTimer.unref();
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
    if (provisioningTimer) clearInterval(provisioningTimer);
    return disposal ??= (async () => {
      await preparation?.catch(() => {});
      const stoppingRoles = [...roles.values()].map(app => app.connection.stop());
      await provisioning.drain();
      await Promise.all(stoppingRoles);
      await Promise.all([legacy.dispose(), ...[...roles.values()].map(async app => {
        await app.connection.stop();
        await app.actions.drain();
        await app.connection.dispose();
      })]);
      await Promise.all([catalog.drain(), operations.drain(), legacyStorage?.drain()]);
      await Promise.all([catalog.close(), operations.close(), legacyStorage?.close()]);
      await releaseRoot?.();
    })().catch(error => { disposal = undefined; throw error; });
  }

  return { legacy, start: () => starting ??= startAll(), status, setEnabled, dispose, refreshProvisioning,
    managementAvailable: () => startupResult?.managementAvailable === true };
}
