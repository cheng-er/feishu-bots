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
  const roles = new Map<string, { connection: ReturnType<typeof createRoleRuntime>; actions: WriteChain; storage: Storage; pendingDisables: number }>();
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
    const result = startupResult = await loadStartup(deps.root, now, { deferCatalogMigration: true }).catch(async error => {
      await releaseRoot?.();
      releaseRoot = undefined;
      throw error;
    });
    legacyStorage = result.legacy;
    if (disposed) return result;
    if (result.managementAvailable) {
      try { await catalog.load(); }
      catch (error) {
        if (disposed && error instanceof UserFacingError && error.code === "STOPPED") return result;
        throw error;
      }
    }
    if (disposed) return result;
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
    roles.set(role.appId, { connection, storage, actions: new WriteChain(), pendingDisables: 0 });
  }

  function enabledNow(appId: string) {
    if (disposed || roles.get(appId)?.pendingDisables) return false;
    const entries = startupResult?.managementAvailable ? catalog.get().apps : startupResult?.ready;
    return entries?.[appId]?.enabled === true;
  }

  function mayStartExistingRole(appId: string) {
    return enabledNow(appId) && (!startupResult?.managementAvailable ||
      !Object.values(operations.get().operations).some(op => op.appId === appId && op.phase === "verifying_owner"));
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
        const sourceCurrent = () => {
          if (disposed) return false;
          const identity = managerIdentity();
          const current = operations.get().operations[op.id];
          return identity?.appId === op.managerAppId && identity.openId === op.managerOwnerOpenId &&
            identity.verifiedAt === op.managerVerifiedAt && current?.phase === "verifying_owner" &&
            current.managerAppId === op.managerAppId && current.managerOwnerOpenId === op.managerOwnerOpenId &&
            current.managerVerifiedAt === op.managerVerifiedAt && current.appId === op.appId &&
            current.creatorOpenId === op.creatorOpenId && current.agentOwnerOpenId === op.agentOwnerOpenId &&
            current.plannedAgentId === op.plannedAgentId;
        };
        if (op.appId.toLowerCase() === manager.appId.toLowerCase()) throw new Error("Provision app conflicts with manager");
        const duplicates = Object.values(operations.get().operations).filter(row => row.appId?.toLowerCase() === op.appId!.toLowerCase() && row.phase === "verifying_owner");
        if (duplicates.length !== 1) throw new Error("Provision app has conflicting operations");
        let role = catalog.get().apps[op.appId];
        if (!role) {
          const appId = op.appId;
          const stopped = new Error("Provision catalog stopped");
          const checkSource = () => {
            if (!sourceCurrent()) throw stopped;
          };
          try {
            await catalog.update(draft => {
              checkSource();
              if (Object.keys(draft.apps).some(id => id.toLowerCase() === appId.toLowerCase())) throw new Error("Provision app conflicts with catalog");
              draft.apps[appId] = { appId, name: op.name, description: op.description, origin: "register", enabled: true,
                managedBy: { appId: op.managerAppId, openId: op.managerOwnerOpenId }, target: null };
            }, checkSource);
          } catch (error) {
            if (error === stopped || (disposed && error instanceof UserFacingError && error.code === "STOPPED")) continue;
            throw error;
          }
          if (!sourceCurrent()) continue;
          role = catalog.get().apps[appId];
        }
        if (!sourceCurrent()) continue;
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
        const authorized = () => {
          if (!sourceCurrent() || !enabledNow(op.appId!)) return false;
          const currentRole = catalog.get().apps[op.appId!];
          return !!currentRole && !currentRole.target && currentRole.origin === "register" &&
            currentRole.managedBy.appId === op.managerAppId && currentRole.managedBy.openId === op.managerOwnerOpenId &&
            op.agentOwnerOpenId === op.creatorOpenId;
        };
        await bindProvisionOwner(operations, app.storage.state, op.id, deps.clock ? deps.clock.now() : new Date().toISOString(), authorized, () => disposed);
        if (disposed) return;
        await app.actions.run(async () => {
          if (!authorized()) return;
          if (app!.connection.status().mode === "verification" && app!.connection.status().connection === "ready") {
            await app!.connection.stop();
            if (!authorized()) return;
          }
          await app!.connection.start(authorized);
        });
        if (disposed) return;
      }
    });
  }

  let starting: Promise<void> | undefined;
  async function startAll() {
    if (disposed) throw new UserFacingError("STOPPED");
    const startup = legacy.start();
    const startingRoles = prepare().then(() => Promise.all([...roles].map(([appId, app]) =>
      app.actions.run(() => app.connection.start(() => mayStartExistingRole(appId))))));
    await Promise.all([startup, startingRoles]);
    if (disposed) return;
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
    if (disposed || !app || !startup.managementAvailable) throw new UserFacingError("STOPPED");
    // A disable queued behind startup must still prevent that startup opening a socket.
    if (!enabled) app.pendingDisables++;
    await app.actions.run(async () => {
      try {
        const checkActive = () => {
          if (disposed) throw new UserFacingError("STOPPED");
        };
        await catalog.update(draft => {
          checkActive();
          draft.apps[appId].enabled = enabled;
        }, checkActive);
        if (disposed) return;
        if (enabled && mayStartExistingRole(appId)) await app.connection.start(() => mayStartExistingRole(appId));
        else await app.connection.stop();
      } finally {
        if (!enabled) app.pendingDisables--;
      }
    });
    if (enabled && !disposed) await refreshProvisioning();
  }

  function dispose() {
    disposed = true;
    if (provisioningTimer) clearInterval(provisioningTimer);
    return disposal ??= (async () => {
      const closingCatalog = catalog.close();
      const stoppingRoles = [...roles.values()].map(app => app.connection.stop());
      const closingStates = [...roles.values()].map(app => app.storage.state.close());
      await Promise.all([closingCatalog, preparation?.catch(() => {}), provisioning.drain(), ...stoppingRoles, ...closingStates]);
      await Promise.all([legacy.dispose(), ...[...roles.values()].map(async app => {
        await app.connection.stop();
        await app.actions.drain();
        await app.connection.dispose();
      })]);
      await Promise.all([catalog.drain(), operations.drain(), legacyStorage?.drain()]);
      await Promise.all([operations.close(), legacyStorage?.close()]);
      await releaseRoot?.();
    })().catch(error => { disposal = undefined; throw error; });
  }

  return { legacy, start: () => starting ??= startAll(), status, setEnabled, dispose, refreshProvisioning,
    managementAvailable: () => startupResult?.managementAvailable === true };
}
