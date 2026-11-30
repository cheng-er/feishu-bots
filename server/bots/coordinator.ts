import { createHash } from "node:crypto";
import { once } from "node:events";
import { readFile, realpath } from "node:fs/promises";
import { join } from "node:path";
import { createWizardSnapshot, readBotDirsConfig } from "../../shared/provision.ts";
import type { BotCatalog } from "../../shared/bots.ts";
import { createServer } from "node:net";
import { UserFacingError } from "../core/errors.ts";
import { createRoleRuntime, type createRuntime, type RoleRuntimeDependencies } from "../runtime.ts";
import { AgentOwnership, BotCatalogStore, loadStartup } from "../store/bot-catalog.ts";
import { BotOperationsStore, type BotSetupOperation } from "../store/bot-operations.ts";
import { WriteChain } from "../store/chain.ts";
import { appDataRoot, assembleStorage, ensureDir } from "../store/paths.ts";
import { deleteAppSecret } from "../store/secret-store.ts";
import { migrateLegacyOwnerUnion, OwnerUnionStore } from "../store/owner-union.ts";
import { StoreCorruptError } from "../store/files.ts";
import { createRateLimiter } from "../cards/rate-gate.ts";
import { bindProvisionOwner, connectProvisionAgent, welcomeIntent, welcomeWindowOpen } from "./provision.ts";
import { provisionAgent } from "../paseo/provision-agent.ts";
import { formatWelcomeMode, setupResultCard, setupUncertainCard, setupWelcomeCard, setupWelcomeFailureCard, type SetupWelcomeDetails } from "./setup-cards.ts";
import { ManagementService, roleGeneration, type ManagementContext, type ManagementRuntime } from "./management.ts"; import { summarizeBotStatuses, type BotDashboardInput } from "./management-dashboard.ts";
import type { ManagementSettingsPort } from "./management-handler.ts";
import { findProviderInCatalog } from "../commands/settings.ts";
import { hasRoleSessionWork } from "../commands/new-session.ts";
import { roleBindingGeneration } from "./role-stop.ts";
import { directoryLabel, modelLabel } from "./management-cards.ts";
import { managementEn } from "../../shared/i18n/en.ts";
import { managementZhCN } from "../../shared/i18n/zh-CN.ts";
import type { Locale } from "../../shared/settings.ts";
import { messages } from "../i18n.ts";
import { welcomeFollowUpTexts } from "../channel/feishu/follow-up.ts";
import { systemClock, wait, within } from "../paseo/deadline.ts";
import { logDiagnostic } from "../diag/log.ts";
import { ImportAppService, type ImportDraft, type ImportAgentTarget, type ImportHandoffRuntime, type ImportVerifier } from "./import-app.ts";
import { createFeishuDeps, validateAppId } from "../channel/feishu/feishu-channel.ts";
import { loadLark } from "../channel/feishu/runtime-loader.ts";
import { probe } from "../channel/feishu/probe.ts";
import { connectLocalDaemon, createDaemonBotSettingsPort, type BotSettingsDaemonPort } from "../paseo/daemon.ts";
import { createAgentPort } from "../paseo/agents.ts";
import type { NormalizedMessage } from "../core/types.ts";
import { remember, cardUuid } from "../core/index.ts";
import { isUsableBotName } from "./default-name.ts";
type Release = () => Promise<void>;
type Storage = ReturnType<typeof assembleStorage>;
type CoordinatorDeps = Parameters<typeof createRuntime>[0] & Omit<RoleRuntimeDependencies, "claimApplication"> & {
  provisionAgentHost?: typeof connectProvisionAgent;
  importExternal?: Pick<ImportHandoffRuntime, "confirmExternalStopped" | "collectForwardUnconfirmed" | "restoreExternal">;
  botSettingsPort?: BotSettingsDaemonPort;
};
type Role = BotCatalog["apps"][string];
type RoleEntry = { record: Role; connection: ReturnType<typeof createRoleRuntime>; actions: WriteChain; storage: Storage; pendingDisables: number };
const activationPhases = new Set(["creating_agent", "connecting", "sending_welcome", "updating_confirmation"]);
const needsWelcomeFailureCard = (op: BotSetupOperation) => op.phase === "needs_reconciliation" &&
  !!op.welcomeUuid && !op.welcomeMessageId && !!op.errorCode && !op.welcomeFailureReported;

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
  const cardLimiter = deps.cardLimiter ?? createRateLimiter(deps.clock ?? { ...systemClock, now: () => new Date().toISOString() });
  const claimApplication = deps.claimApplication ?? (appId => claimBotLease("app:" + appId.toLowerCase()));
  const now = deps.clock ? () => Date.parse(deps.clock!.now()) : Date.now;
  const catalog = new BotCatalogStore({ root: deps.root });
  const operations = new BotOperationsStore({ root: deps.root }), ownerUnion = new OwnerUnionStore({ root: deps.root });
  const roles = new Map<string, RoleEntry>();
  const appStorage = new Map<string, Storage>();
  const identityWrites = new WriteChain();
  const lifetime = new AbortController();
  const withIdentityLock = <T>(work: () => Promise<T>) => identityWrites.run(async () => {
    lifetime.signal.throwIfAborted();
    return work();
  });
  function storageFor(appId: string) {
    const key = appId.toLowerCase();
    let storage = appStorage.get(key);
    if (!storage) { storage = assembleStorage(deps.root, appId); appStorage.set(key, storage); }
    return storage;
  }
  let ownership: AgentOwnership;
  let importService: ImportAppService | undefined;
  const provisioning = new WriteChain();
  let provisioningTimer: ReturnType<typeof setInterval> | undefined;
  let releaseRoot: Release | undefined;
  let legacyStorage: Storage | undefined;
  let ownershipView: AgentOwnership | undefined;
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
    ownership = new AgentOwnership({ catalog, operations, legacy: legacyStorage.state, now },
      () => result.managementAvailable ? catalog.get().apps : result.ready,
      () => operationsLoaded ? operations.get() : { version: 1, operations: {} });
    if (result.managementAvailable) {
      const imports = new ImportAppService({ root: deps.root, catalog, secretFor: id => storageFor(id).secrets,
        assertCurrent: () => lifetime.signal.throwIfAborted(),
        withIdentityLock, legacyAppId, assertAvailable: async id => {
          if (registrationUses(id)) throw new Error("Duplicate application ID");
        },
        probe: async credentials => {
          validateAppId(credentials.appId);
          const adapter = await (deps.feishuForApp?.(credentials.appId) ?? loadLark().then(createFeishuDeps));
          return probe(credentials, adapter, deps.clock ?? systemClock, lifetime.signal, true);
        },
      });
      try { await imports.load(); importService = imports; }
      catch { logDiagnostic("STORE_CORRUPT", { operation: "bots.importLoad" }); }
    }
    if (disposed) return result;
    await migrateRootUnion();
    for (const role of Object.values(result.ready)) {
      const storage = storageFor(role.appId);
      addRole(role, storage);
    }
    if (result.managementAvailable) {
      const role = (appId: string) => {
        const entry = roles.get(appId);
        if (!entry) throw new Error("Role unavailable");
        return entry;
      };
      const authorized = (context: ManagementContext) => {
        const identity = legacyStorage!.state.get().verifiedFeishuIdentity;
        return !disposed && context.privateChat && !!identity?.verifiedAt && identity.appId === context.managerAppId &&
          identity.openId === context.ownerOpenId && (context.verifiedAt === undefined || identity.verifiedAt === context.verifiedAt);
      };
      const adapter: ManagementRuntime = {
        isActive: () => !disposed,
        authorize: async context => authorized(context),
        canEnable: (appId, context) => authorized(context) && !role(appId).pendingDisables && !hasPendingOwner(appId) && allowsRoleStart(appId),
        assertAction: appId => { if (isImport(appId)) throw new Error("Import requires maintenance"); },
        removeCredentials: appId => withIdentityLock(() => deleteAppSecret(appDataRoot(deps.root, appId))),
        status: async appId => {
          const connection = status(appId);
          if (connection && "repair" in connection && connection.repair) return "repair";
          if (connection?.connection === "ready" && "mode" in connection && connection.mode !== "verified") return "repair";
          return connection?.connection === "ready" ? "online" : "error";
        },
        modelName: agentId => legacy.modelName(agentId), dashboardStatus: appId => readRoleDashboardStatus(appId),
        inFlightTasks: appId => role(appId).connection.inFlightTasks(),
        stopInFlight: (appId, tasks) => role(appId).connection.stopInFlight(tasks),
        validateEnable: async appId => {
          const item = catalog.get().apps[appId];
          if (!item || !item.target || result.repair[appId] || !allowsRoleStart(appId)) throw new Error("Role requires repair");
          await role(appId).connection.validateEnable();
        },
        start: async (appId, mayStart) => {
          await confirmImportStopped(appId);
          await startReady(role(appId).connection, () => mayStart() && allowsRoleStart(appId));
        },
        stop: appId => { releaseWelcomeHold(appId); return role(appId).connection.stop(); },
        retire: async appId => { releaseWelcomeHold(appId); await role(appId).connection.dispose(); },
        forget: async appId => { releaseWelcomeHold(appId); roles.delete(appId); appStorage.delete(appId.toLowerCase()); },
        withQuiesced: (appId, work) => {
          const entry = roles.get(appId);
          if (!entry && !catalog.get().apps[appId]) return work();
          if (!entry) throw new Error("Role unavailable");
          return entry.actions.run(() => {
            if (isImport(appId) && importService?.connectionPolicy(appId) !== "active") throw new Error("Import requires maintenance");
            return entry.connection.withQuiesced(work);
          });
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
    if (result.managementAvailable && operationsLoaded && !disposed) ownershipView = ownership;
    return result;
  }

  const prepare = () => preparation ??= initialize();
  const roleOwned = (agentId: string) => {
    if (!startupResult?.managementAvailable || !ownershipView || !importService || disposed) return true;
    return ownershipView.isRoleOwned(agentId) || importService.hasReservedAgent(agentId);
  };
  const legacyAppId = async () => (await legacyStorage!.secrets.read())?.appId ?? null;
  const registrationUses = (appId: string) => Object.values(operations.get().operations)
    .some(op => op.appId?.toLowerCase() === appId.toLowerCase());
  const catalogUses = (appId: string) => Object.keys(catalog.get().apps).some(id => id.toLowerCase() === appId.toLowerCase());
  const assertAvailable = (appId: string) => {
    if (!startupResult?.managementAvailable || !importService) throw new Error("Application identities unavailable");
    if (catalogUses(appId) || registrationUses(appId) || importService.has(appId)) throw new Error("Duplicate application ID");
  };
  const botSettingsPort = deps.botSettingsPort ?? createDaemonBotSettingsPort(deps.home, { signal: lifetime.signal });
  const managementSettings: ManagementSettingsPort = {
    readConfig: agentId => botSettingsPort.readConfig(agentId),
    supportsAgentConfigApply: () => botSettingsPort.supportsAgentConfigApply(),
    applyAgentConfig: (agentId, config) => botSettingsPort.applyAgentConfig(agentId, config),
    setAgentModel: (agentId, modelId) => botSettingsPort.setAgentModel(agentId, modelId),
    setAgentThinkingOption: (agentId, thinkingId) => botSettingsPort.setAgentThinkingOption(agentId, thinkingId),
    setAgentMode: (agentId, modeId) => botSettingsPort.setAgentMode(agentId, modeId),
    ...(botSettingsPort.withConnection ? { withConnection: botSettingsPort.withConnection.bind(botSettingsPort) } : {}),
    inspect: async (appId, generation) => {
      const role = catalog.get().apps[appId];
      if (!role || !role.enabled || !role.target || roleGeneration(role) !== generation) return null;
      const conn = status(appId);
      if (conn?.connection !== "ready" || ("repair" in conn && conn.repair)) return null;
      const [current, rawCatalog] = await Promise.all([
        botSettingsPort.readConfig(role.target.agentId),
        botSettingsPort.readCatalog(),
      ]);
      if (!current || current.archived) return null;
      const provider = findProviderInCatalog(rawCatalog, current.provider);
      if (!provider || !provider.models.length) return null;
      return { appId, agentId: role.target.agentId, name: role.name, generation, provider, current };
    },
    validateTarget: session => {
      const role = catalog.get().apps[session.appId];
      if (!role || !role.enabled || !role.target || role.target.agentId !== session.agentId || roleGeneration(role) !== session.generation) return false;
      const conn = status(session.appId);
      return conn?.connection === "ready" && !("repair" in conn && conn.repair);
    },
  };
  const legacy = buildLegacy({ ...deps, roleOwned, cardLimiter, prepareStorage: async () => (await prepare()).legacy, ownerUnion, claimApplication,
    managementService: () => managementService, managementSettings, withIdentityLock, onProvisionRegistrationSettled: () => triggerRefreshProvisioning(),
    assertLegacyApp: async appId => {
      if (appId.toLowerCase() !== (await legacyAppId())?.toLowerCase()) assertAvailable(appId);
    },
    assertRegistrationApp: async appId => {
      assertAvailable(appId);
      if (appId.toLowerCase() === (await legacyAppId())?.toLowerCase()) throw new Error("Duplicate application ID");
    },
    provisionSecrets: appId => storageFor(appId).secrets,
  });

  function managerIdentity() {
    if (!legacyStorage || legacy.status().state !== "running" || legacy.connectionStatus()?.connection !== "ready") return null;
    return ownerUnion.attach(legacyStorage.state.get().verifiedFeishuIdentity, legacy.connectionStatus()?.appId);
  }

  // P026-N 接线开始
  function roleSessionPorts(): Pick<RoleRuntimeDependencies, "sessionSwitch"> {
    return {
      sessionSwitch: {
        saved(scope) {
          const role = catalog.get().apps[scope.appId];
          if (role?.origin !== "register" || role.target?.ownerOpenId !== scope.ownerOpenId) return;
          const op = Object.values(operations.get().operations).find(row =>
            row.appId === scope.appId && row.phase === "complete" && row.creatorOpenId === scope.ownerOpenId &&
            row.agentOwnerOpenId === scope.ownerOpenId && row.managerAppId === role.managedBy.appId &&
            row.managerOwnerOpenId === role.managedBy.openId);
          if (!op) return;
          return { provider: op.provider, model: op.model, cwd: op.cwd,
            modeId: op.modeId ?? null, thinkingOptionId: op.thinkingOptionId ?? null, archived: true };
        },
        rebind: rebindRole,
      },
    };
  }

  async function rebindRole(expected: Parameters<NonNullable<RoleRuntimeDependencies["sessionSwitch"]>["rebind"]>[0], agentId: string, cwd: string) {
    const { appId } = expected;
    const app = roles.get(appId);
    if (!app) throw new UserFacingError("STOPPED");
    return app.actions.run(async () => {
      const previous = catalog.get().apps[appId];
      const assertExpected = () => {
        const current = catalog.get().apps[appId];
        const state = app.storage.state.get();
        const identity = state.verifiedFeishuIdentity;
        if (!startupResult?.managementAvailable || !enabledNow(appId) || current?.origin !== "register" || current.target?.agentId !== expected.agentId ||
            roleGeneration(current) !== expected.generation || identity?.appId !== appId ||
            identity.openId !== expected.ownerOpenId || identity.verifiedAt !== expected.verifiedAt ||
            roleBindingGeneration(state, current.target.boundAt, expected.chatId) !== expected.boundAt) {
          throw new UserFacingError("STOPPED");
        }
      };
      assertExpected();
      const oldTarget = previous.target!;
      const oldTime = Date.parse(oldTarget.boundAt);
      const boundAt = new Date(Math.max(now(), Number.isFinite(oldTime) ? oldTime + 1 : 0)).toISOString();
      const nextTarget = { ...oldTarget, agentId, cwd, boundAt };
      return app.connection.withQuiesced(async () => {
        assertExpected();
        if (hasRoleSessionWork(app.storage.state.get(), appId)) throw new UserFacingError("STOPPED");
        await app.connection.stopAndConfirm();
        const before = app.storage.state.get().bindings.filter(binding =>
          binding.agentId === oldTarget.agentId && binding.ownerOpenId === oldTarget.ownerOpenId);
        let published: Role | undefined;
        let movedBindings = false;
        try {
          const assigned = await withIdentityLock(() => ownership.assignRole(appId, nextTarget, previous, assertExpected));
          published = assigned.apps[appId];
          if (before.length) {
            await app.storage.state.update(draft => {
              for (const binding of draft.bindings) {
                if (!before.some(old => old.chatId === binding.chatId && old.boundAt === binding.boundAt &&
                    old.agentId === binding.agentId && old.ownerOpenId === binding.ownerOpenId)) continue;
                binding.agentId = agentId;
                binding.boundAt = boundAt;
              }
            });
            movedBindings = true;
          }
          app.connection.setProvisionTarget(published);
          app.record = published;
          const committed = roleGeneration(published);
          await startReady(app.connection, () => {
            const current = catalog.get().apps[appId];
            return enabledNow(appId) && !!current && roleGeneration(current) === committed;
          });
          return committed;
        } catch (error) {
          const stopping = Promise.allSettled([app.connection.stopAndConfirm()]);
          if (published) {
            await withIdentityLock(() => ownership.assignRole(appId, oldTarget, published));
            if (movedBindings) await app.storage.state.update(draft => {
              for (const binding of draft.bindings) {
                const old = before.find(row => row.chatId === binding.chatId);
                if (old && binding.agentId === agentId && binding.boundAt === boundAt) Object.assign(binding, old);
              }
            });
          }
          const [stopped] = await stopping;
          if (stopped.status === "rejected") throw new AggregateError([error, stopped.reason], "Role rollback could not close the new connection");
          const current = catalog.get().apps[appId];
          if (current) {
            app.connection.setProvisionTarget(current);
            app.record = current;
            if (mayStartExistingRole(appId)) await startReady(app.connection, () => mayStartExistingRole(appId));
          }
          throw error;
        }
      });
    });
  }

  // P026-N 接线结束

  function roleConnection(role: Role, storage: Storage) {
    const importHooks = isImport(role.appId, role) ? {
      importPolicy: () => {
        const policy = importService?.connectionPolicy(role.appId) ?? "blocked";
        return policy === "active" && !enabledNow(role.appId) ? "blocked" : policy;
      },
      importVerificationEvent: () => importService?.verificationEvent(role.appId),
      onImportVerification: (message: NormalizedMessage, signal: AbortSignal) => {
        const app = roles.get(role.appId);
        if (app) void app.actions.run(() => verifyImport(app, message, signal))
          .catch(() => logDiagnostic("INTERNAL", { operation: "bots.importVerification" }));
      },
    } : {};
    return createRoleRuntime(role, storage, { ...deps, ...importHooks, claimApplication, cardLimiter, mediaLocale: () => legacy.locale(),
      ...roleSessionPorts(),
      botSettings: {
        port: botSettingsPort,
        validateTarget: (id, agentId) => {
          const entry = catalog.get().apps[id];
          return !!entry && entry.enabled && entry.target?.agentId === agentId && !startupResult?.repair[id];
        },
        roleName: id => catalog.get().apps[id]?.name ?? role.name,
        roleGeneration: id => {
          const entry = catalog.get().apps[id];
          return entry ? roleGeneration(entry) : "";
        },
      },
      onRoleReady: id => {
        if (disposed || !waitingForRoleReady.delete(id)) return;
        if (!startupResult?.managementAvailable) { releaseWelcomeHold(id); return; }
        triggerRefreshProvisioning();
      },
      provisionedPrivateMedia: (id, target) => {
        if (disposed || !startupResult?.managementAvailable) return null;
        const roleEntry = roles.get(id);
        const entry = catalog.get().apps[id];
        if (!entry || entry.origin !== "register" || !entry.enabled || !entry.target || roleEntry?.pendingDisables) return null;
        if (entry.target.agentId !== target.agentId || entry.target.ownerOpenId !== target.ownerOpenId ||
            entry.target.boundAt !== target.boundAt) return null;
        const op = Object.values(operations.get().operations).find(row =>
          row.phase === "complete" &&
          !row.confirmationClosedReason &&
          row.appId === id &&
          row.managerAppId === entry.managedBy.appId &&
          row.managerOwnerOpenId === entry.managedBy.openId &&
          row.cwd === entry.target!.cwd &&
          row.plannedAgentId === target.agentId &&
          row.creatorOpenId === target.ownerOpenId &&
          row.agentOwnerOpenId === target.ownerOpenId);
        return op ? {
          operationId: op.id, appId: id, agentId: target.agentId, ownerOpenId: target.ownerOpenId,
          ...(op.welcomeChatId ? { welcomeChatId: op.welcomeChatId } : {}),
        } : null;
      },
    });
  }
  const waitingForRoleReady = new Set<string>();
  const heldWelcomeApps = new Set<string>();
  function releaseWelcomeHold(appId: string) {
    waitingForRoleReady.delete(appId);
    heldWelcomeApps.delete(appId);
    roles.get(appId)?.connection.setWelcomeHold(false);
  }
  function releaseHeldWelcomes(filter?: (appId: string) => boolean) {
    for (const id of [...heldWelcomeApps]) {
      if (!filter || filter(id)) releaseWelcomeHold(id);
    }
  }
  function migrateRootUnion() {
    return withIdentityLock(() => migrateLegacyOwnerUnion(legacyStorage!.state, ownerUnion, () => {
      if (disposed) throw new UserFacingError("STOPPED");
    }));
  }

  function addRole(role: Role, storage: Storage) {
    roles.set(role.appId, { record: role, connection: roleConnection(role, storage), storage, actions: new WriteChain(), pendingDisables: 0 });
  }

  function isImport(appId: string, role = roles.get(appId)?.record) {
    return role?.importHandoff === true || importService?.has(appId) === true;
  }

  function allowsRoleStart(appId: string) {
    return !isImport(appId) || importService?.connectionPolicy(appId) === "active";
  }

  function external() {
    if (!deps.importExternal) throw new Error("Import listener requires confirmation");
    return deps.importExternal;
  }

  async function confirmImportStopped(appId: string) {
    if (isImport(appId)) await external().confirmExternalStopped(appId);
    lifetime.signal.throwIfAborted();
  }

  async function startReady(connection: RoleEntry["connection"], mayStart: () => boolean) {
    await connection.start(mayStart);
    const deadline = Date.now() + 30_000;
    while (connection.status().connection === "connecting" && Date.now() < deadline && mayStart()) await wait(100);
    if (!mayStart()) throw new UserFacingError("STOPPED");
    if (connection.status().connection !== "ready") throw new Error("Role connection unavailable");
  }

  async function useImports() {
    await prepare();
    if (disposed || !startupResult?.managementAvailable || !importService) throw new Error("Import maintenance unavailable");
    return importService;
  }

  async function withImport<T>(appId: string, work: (service: ImportAppService, app: RoleEntry) => Promise<T>) {
    const service = await useImports();
    if (!service.has(appId)) throw new Error("Unknown import");
    let app = roles.get(appId);
    if (!app) {
      const role = catalog.get().apps[appId];
      if (!role || startupResult?.repair[appId]) throw new Error("Import requires repair");
      addRole(role, storageFor(appId));
      app = roles.get(appId)!;
    }
    const entry = app;
    return entry.actions.run(() => {
      lifetime.signal.throwIfAborted();
      return work(service, entry);
    });
  }

  function beginImport(appId: string) {
    return withImport(appId, startImportVerification);
  }

  function startImportVerification(service: ImportAppService, app: RoleEntry) {
    const appId = app.record.appId;
    return service.beginHandoff(appId, {
      ...external(),
      startVerification: () => startReady(app.connection, () => !disposed && service.connectionPolicy(appId) === "verification-only"),
    });
  }

  async function verifyImport(app: RoleEntry, message: Pick<NormalizedMessage, "chatType" | "senderType" | "senderOpenId" | "senderUnionId" | "messageId">,
                              signal: AbortSignal, recovering = false) {
    const appId = app.record.appId;
    const service = await useImports();
    if (signal.aborted || (!recovering && service.connectionPolicy(appId) !== "verification-only")) return;
    const verifier: ImportVerifier = {
      verify: ({ role, expected }) => withIdentityLock(async () => {
        const owner = managerIdentity();
        if (!owner?.verifiedAt || owner.appId !== role.managedBy.appId || owner.openId !== role.managedBy.openId ||
            !owner.unionId || owner.unionId !== message.senderUnionId || message.chatType !== "p2p" ||
            message.senderType !== "user" || signal.aborted) return null;
        const verificationId = message.messageId;
        const managerVerifiedAt = owner.verifiedAt;
        if (expected && (expected.verificationId !== verificationId || expected.managerVerifiedAt !== managerVerifiedAt)) return null;
        const generation = legacy.provisionGeneration?.();
        const assertCurrent = () => {
          const current = managerIdentity();
          if (disposed || generation !== legacy.provisionGeneration?.() || current?.appId !== owner.appId ||
              current.openId !== owner.openId || current.unionId !== owner.unionId || current.verifiedAt !== managerVerifiedAt)
            throw new Error("Manager identity changed");
        };
        const ownerOpenId = message.senderOpenId;
        await app.storage.state.update(draft => {
          assertCurrent();
          signal.throwIfAborted();
          const current = draft.verifiedFeishuIdentity;
          if (current && (current.appId !== appId || current.openId !== ownerOpenId ||
              (current.unionId && current.unionId !== owner.unionId))) throw new Error("Import identity conflict");
          draft.f6AppId = appId;
          draft.verifiedFeishuIdentity = { appId, openId: ownerOpenId, unionId: owner.unionId,
            verifiedAt: current?.verifiedAt ?? new Date(now()).toISOString() };
          draft.seen = remember(draft.seen, verificationId);
        }, assertCurrent);
        return { appId, ownerOpenId, verificationId, managerVerifiedAt, assertCurrent };
      }),
    };
    await service.completeHandoff(appId, { appId }, {
      verifier, ownership: { assignRole: (...args) => withIdentityLock(() => ownership.assignRole(...args)) },
      agent: { ensure: async ({ agent, ownerOpenId }) => {
        if (!agent) throw new Error("Import requires a fixed agent");
        const boundAt = app.storage.state.get().verifiedFeishuIdentity?.verifiedAt;
        if (!boundAt) throw new Error("Import owner unavailable");
        const host = deps.connectRole
          ? await deps.connectRole(deps.home, { clientId: "feishu-import:" + appId, signal: lifetime.signal })
          : await connectLocalDaemon(deps.home, { clientId: "feishu-import:" + appId, signal: lifetime.signal })
            .then(connection => ({ ...connection, agent: createAgentPort(connection) }));
        try {
          const info = await host.agent?.agentInfo(agent.agentId, lifetime.signal);
          if (!info || info.archived || info.cwd !== agent.cwd) throw new Error("Import agent or working directory unavailable");
          return { ...agent, ownerOpenId, boundAt };
        } finally { await host.close(); }
      } },
      runtime: { activate: async (_id, next, assertCurrent) => {
        await app.connection.stopAndConfirm();
        await confirmImportStopped(appId);
        assertCurrent();
        app.connection.setProvisionTarget(next);
        await startReady(app.connection, () => {
          try { assertCurrent(); return !app.pendingDisables; }
          catch { return false; }
        });
      } },
    }).catch(async error => {
      if (service.connectionPolicy(appId) === "blocked") {
        try { await app.connection.stopAndConfirm(); }
        catch (closeError) { throw new AggregateError([error, closeError], "Blocked import cleanup incomplete"); }
      }
      throw error;
    });
    app.connection.kick();
    if (await service.claimWelcome(appId)) {
      const target = catalog.get().apps[appId]?.target;
      const current = () => enabledNow(appId) && service.connectionPolicy(appId) === "active";
      if (target && current()) {
        const welcomeLocale = legacy.locale();
        const details = await resolveWelcomeDetails({ locale: welcomeLocale, cwd: target.cwd, agentId: target.agentId });
        if (!current()) return;
        const receipt = await app.connection.sendProvisionWelcome(target.ownerOpenId, setupWelcomeCard(welcomeLocale, catalog.get().apps[appId]?.name, details),
          cardUuid("import:" + app.record.managementRevision, 0), current);
        if (receipt?.kind === "dispatched" && receipt.result.kind === "sent" && current()) {
          app.connection.pushWelcomeFollowUp?.(receipt.result.messageId, welcomeFollowUpTexts(messages(welcomeLocale)), current);
          await service.recordWelcome(appId, receipt.result.messageId);
        } else
          logDiagnostic("INTERNAL", { operation: "bots.importWelcomeUnconfirmed" });
      }
    }
  }

  const imports = {
    async createDraft(input: ImportDraft & { agent: ImportAgentTarget }) {
      if (!input.agent) throw new Error("Import requires a fixed agent");
      const service = await useImports();
      const release = ownership.holdRoleAgent(input.agent.agentId);
      try { await service.createDraft(input); }
      finally { release(); }
      const appId = input.credentials.appId;
      if (!disposed && !roles.has(appId)) addRole(catalog.get().apps[appId], storageFor(appId));
    },
    async probeDraft(appId: string) { return (await useImports()).probeDraft(appId); },
    beginHandoff: beginImport,
    resumeHandoff: (appId: string) => withImport(appId, async (service, app) => {
      const proof = service.recoveryProof(appId);
      if (!proof) throw new Error("Import has no verified event to resume");
      await app.storage.state.load();
      const state = app.storage.state.get();
      const owner = state.verifiedFeishuIdentity;
      if (owner?.appId !== appId || owner.openId !== proof.ownerOpenId || !owner.unionId ||
          !state.seen.includes(proof.verificationId)) throw new Error("Import proof requires reconciliation");
      await verifyImport(app, { messageId: proof.verificationId, senderOpenId: owner.openId, senderUnionId: owner.unionId,
        chatType: "p2p", senderType: "user" }, lifetime.signal, true);
    }),
    async recordUnconfirmed(appId: string, events: Parameters<ImportAppService["recordUnconfirmed"]>[1]) {
      return (await useImports()).recordUnconfirmed(appId, events);
    },
    async unconfirmed(appId: string) { return (await useImports()).unconfirmed(appId); },
    rollback: (appId: string) => withImport(appId, (service, app) => service.rollback(appId, {
      restoreExternal: id => external().restoreExternal(id),
      stopAndConfirm: () => app.connection.stopAndConfirm(),
      collectUnconfirmed: () => app.connection.unconfirmed(),
    })),
    async withdraw(appId: string) {
      const service = await useImports();
      const app = roles.get(appId);
      const withdraw = async () => {
        await service.withdraw(appId, { stopAndConfirm: async () => { await app?.connection.stopAndConfirm(); } });
        await app?.connection.dispose();
        await appStorage.get(appId.toLowerCase())?.close();
        roles.delete(appId);
        appStorage.delete(appId.toLowerCase());
      };
      if (app) await app.actions.run(withdraw);
      else await withdraw();
    },
  };

  function enabledNow(appId: string) {
    if (disposed || roles.get(appId)?.pendingDisables) return false;
    const entries = startupResult?.managementAvailable ? catalog.get().apps : startupResult?.ready;
    return entries?.[appId]?.enabled === true;
  }

  function hasPendingOwner(appId: string) {
    return startupResult?.managementAvailable &&
      Object.values(operations.get().operations).some(op => op.appId === appId && op.phase === "verifying_owner");
  }

  function mayStartExistingRole(appId: string) {
    return enabledNow(appId) && allowsRoleStart(appId) && !hasPendingOwner(appId) && (!startupResult?.managementAvailable ||
      !Object.values(operations.get().operations).some(op => op.appId === appId && activationPhases.has(op.phase)));
  }

  async function resolveWelcomeDetails(input: {
    locale: Locale;
    provider?: string;
    model?: string;
    cwd?: string;
    modeId?: string;
    agentId?: string;
    operationId?: string;
  }): Promise<SetupWelcomeDetails> {
    try {
      const formSnapshot = input.operationId
        ? Object.values(operations.get().wizardForms ?? {}).find(form => form.operationId === input.operationId)?.snapshot
        : undefined;
      const dirs = formSnapshot?.directories ?? await readBotDirsConfig({
        readText: name => readFile(join(deps.root, name), "utf8"),
      }).catch(() => ({ version: 1 as const, directories: [] }));
      let providers = formSnapshot?.providers ?? [];
      if (!providers.length) {
        const rawCatalog = await botSettingsPort.readCatalog().catch(() => null);
        if (rawCatalog) {
          try { providers = createWizardSnapshot(rawCatalog, dirs).providers; } catch { providers = []; }
        }
      }
      let modelId = input.model?.trim() || undefined;
      let modeId = input.modeId?.trim() || undefined;
      if ((!modelId || !modeId) && input.agentId) {
        const live = await botSettingsPort.readConfig(input.agentId).catch(() => null);
        if (!modelId && live?.model?.trim()) modelId = live.model.trim();
        if (!modeId && live?.modeId?.trim()) modeId = live.modeId.trim();
      }
      const display = { providers, directories: dirs };
      const model = modelId ? modelLabel(modelId, display) : undefined;
      const dirStrings = input.locale === "en" ? managementEn : managementZhCN;
      const directory = input.cwd?.trim() ? directoryLabel(input.cwd.trim(), dirStrings, display) : undefined;
      let mode: string | undefined;
      if (modeId) {
        const providerEntry = (input.provider ? providers.find(p => p.id === input.provider) : undefined) ??
          providers.find(p => p.modes.some(m => m.id === modeId));
        const modeEntry = providerEntry?.modes.find(m => m.id === modeId);
        mode = formatWelcomeMode(modeId, modeEntry?.label ?? modeId, input.locale, providerEntry?.id ?? input.provider);
      }
      return { model, directory, mode };
    } catch {
      return {};
    }
  }

  async function activateProvision(initial: BotSetupOperation, app: RoleEntry, sourceCurrent: () => boolean) {
    const appId = initial.appId!;
    const ownerOpenId = initial.creatorOpenId!;
    let op = initial;
    const roleNow = () => catalog.get().apps[appId];
    const identity = app.storage.state.get().verifiedFeishuIdentity;
    if (identity?.appId !== appId || identity.openId !== ownerOpenId || !identity.verifiedAt ||
        initial.agentOwnerOpenId !== ownerOpenId) return;
    const targetFor = (agentId: string) => ({ agentId, cwd: initial.cwd, ownerOpenId, boundAt: identity.verifiedAt! });
    const sameTarget = (target: Role["target"] | undefined, agentId: string) => {
      const expected = targetFor(agentId);
      return target?.agentId === expected.agentId && target.cwd === expected.cwd &&
        target.ownerOpenId === expected.ownerOpenId && target.boundAt === expected.boundAt;
    };
    const current = () => {
      if (!sourceCurrent() || !enabledNow(appId) || roles.get(appId) !== app) return false;
      const role = roleNow();
      const verified = app.storage.state.get().verifiedFeishuIdentity;
      return role?.origin === "register" && role.managedBy.appId === initial.managerAppId &&
        role.managedBy.openId === initial.managerOwnerOpenId && verified?.appId === appId &&
        verified.openId === ownerOpenId && verified.verifiedAt === identity.verifiedAt;
    };
    const assertCurrent = () => { if (!current()) throw new UserFacingError("STOPPED"); };
    const change = async (mutate: (row: BotSetupOperation) => void, canPublish = current) => {
      const check = () => { if (!canPublish()) throw new UserFacingError("STOPPED"); };
      const snapshot = await operations.update(draft => {
        check();
        const row = draft.operations[op.id];
        if (JSON.stringify(row) !== JSON.stringify(op)) throw new Error("Provision operation changed");
        mutate(row);
      }, check);
      op = snapshot.operations[op.id];
    };
    // P023: the owner may rename the bot on the Feishu confirmation page. Adopt the name Feishu
    // reports everywhere it was recorded at creation (operation, bot directory, later the agent
    // title, welcome and ready cards). An unreadable or unusable name keeps the prefill.
    // The catalog row keeps a name the owner already changed in My bots (`row.name === previous`).
    // The two files are written one after the other; if the process dies in between, the next start
    // reads the name again (nameCheckedAt is still unset) and finishes the operation record.
    const adoptName = async (real: string | null, canPublish = current) => {
      if (!isUsableBotName(real)) return;
      const guard = () => { if (!canPublish()) throw new UserFacingError("STOPPED"); };
      const name = real.trim(), previous = op.name;
      if (name !== previous) {
        await catalog.update(draft => {
          guard();
          const row = draft.apps[appId];
          if (row?.origin === "register" && row.name === previous) row.name = name;
        }, guard);
      }
      await change(row => {
        if (row.name !== name) { row.presetName ??= row.name; row.name = name; }
        row.nameCheckedAt = new Date(now()).toISOString();
      }, canPublish);
    };

    if (!op.nameCheckedAt && (op.phase === "verifying_owner" || op.phase === "creating_agent")) {
      let real: string | null = null;
      try { real = await app.connection.readBotName(lifetime.signal); } catch { /* Keep the prefill; the connection retries below. */ }
      assertCurrent();
      await adoptName(real);
    }

    if (op.phase === "verifying_owner" || op.phase === "creating_agent") {
      if (!roleNow()?.target) {
        const expectedRole = roleNow();
        const assertUnbound = () => {
          assertCurrent();
          if (roleNow()?.target) throw new Error("Provision target changed");
        };
        const directories = await readBotDirsConfig({ readText: name => readFile(join(deps.root, name), "utf8") });
        assertUnbound();
        const connection = await (deps.provisionAgentHost ?? connectProvisionAgent)(deps.home, lifetime.signal);
        try {
          assertUnbound();
          const result = await provisionAgent({ operations, directories,
            verified: { operationId: op.id, appId, ownerOpenId },
            ownership: { updateOperations: mutate => ownership.updateOperations(mutate, assertUnbound) },
            assertCurrent: assertUnbound,
            host: {
              read: async id => { assertUnbound(); return connection.host.read(id); },
              create: async request => { assertUnbound(); await connection.host.create(request); },
            },
          });
          if (result.kind !== "ready") {
            const latest = operations.get().operations[op.id];
            const cardMessageId = latest?.confirmationMessageId ?? latest?.formMessageId;
            if (latest && latest.phase === "needs_reconciliation" && !latest.confirmationClosedReason && cardMessageId && current()) {
              try {
                await legacy.finishProvisionCard(
                  latest.managerAppId,
                  cardMessageId,
                  setupUncertainCard({ locale: legacy.locale(), operationId: latest.id, name: latest.name }),
                  current,
                );
              } catch { /* best-effort UI guidance; user can still click card to see discard */ }
            }
            return;
          }
        } finally {
          await connection.close();
        }
        assertCurrent();
        op = operations.get().operations[op.id];
        await ownership.assignRole(appId, targetFor(op.plannedAgentId!), expectedRole, assertUnbound);
      }
      assertCurrent();
      if (!op.plannedAgentId || !sameTarget(roleNow()?.target, op.plannedAgentId)) return;
      await change(row => { row.phase = "connecting"; });
    }

    const agentId = op.plannedAgentId;
    if (!agentId) return;
    const mayRun = () => current() && sameTarget(roleNow()?.target, agentId);
    if (!mayRun()) return;
    if (!sameTarget(app.record.target, agentId)) {
      await app.connection.stop();
      if (!mayRun() || app.connection.status().connection !== "stopped") return;
      app.record = roleNow();
      app.connection.setProvisionTarget(app.record);
    }

    // Opening the WS and receiving its ready event are distinct; hold user DM
    // dispatch until welcome succeeds or stops holding so welcome lands first.
    const holdWelcome = (op.phase === "connecting" || op.phase === "sending_welcome") &&
      !op.welcomeMessageId && !needsWelcomeFailureCard(op);
    if (holdWelcome) { heldWelcomeApps.add(appId); app.connection.setWelcomeHold(true); }
    let keepWelcomeHold = false;
    try {
      if (!needsWelcomeFailureCard(op)) await app.connection.start(mayRun);
      const ready = () => mayRun() && app.connection.status().connection === "ready" &&
        app.connection.status().mode === "verified";
      if (op.phase === "connecting" || op.phase === "sending_welcome") {
        if (!ready()) {
          keepWelcomeHold = holdWelcome && mayRun();
          if (mayRun()) waitingForRoleReady.add(appId);
          return;
        }
        waitingForRoleReady.delete(appId);
        if (!op.nameCheckedAt) await adoptName(app.connection.botName(), mayRun);
        if (op.welcomeMessageId) {
          await change(row => { row.phase = "updating_confirmation"; }, mayRun);
        } else {
          if (op.phase === "connecting" && !op.welcomeUuid) {
            await change(row => { Object.assign(row, welcomeIntent(now(), legacy.locale())); row.phase = "sending_welcome"; }, ready);
          }
          if (!op.welcomeUuid || !welcomeWindowOpen(op, now())) {
            if (op.errorCode !== "WELCOME_RECEIPT_UNKNOWN") {
              await change(row => { row.errorCode = "WELCOME_RECEIPT_UNKNOWN"; }, mayRun);
            }
            return;
          }
          if (op.welcomeNextAt && Date.parse(op.welcomeNextAt) > now()) return;
          let welcomeChatId: string | undefined;
          const welcomeLocale = op.welcomeLocale ?? legacy.locale();
          const welcomeDetails = await resolveWelcomeDetails({
            locale: welcomeLocale,
            provider: op.provider,
            model: op.model,
            cwd: op.cwd,
            modeId: op.modeId,
            agentId,
            operationId: op.id,
          });
          if (!ready() || !welcomeWindowOpen(op, now())) return;
          const result = await app.connection.sendProvisionWelcome(ownerOpenId, setupWelcomeCard(welcomeLocale, op.name, welcomeDetails), op.welcomeUuid,
            () => ready() && welcomeWindowOpen(op, now()), chatId => { welcomeChatId = chatId; });
          if (result?.kind !== "dispatched" || !mayRun()) return;
          const receipt = result.result;
          if (receipt.kind === "rejected") {
            await change(row => {
              row.phase = "needs_reconciliation";
              // A refusal on replay cannot settle an earlier unknown delivery.
              if (row.errorCode !== "WELCOME_RECEIPT_UNKNOWN") row.errorCode = receipt.code;
              delete row.welcomeNextAt;
            }, mayRun);
          } else if (receipt.kind === "sent") {
            app.connection.pushWelcomeFollowUp?.(receipt.messageId, welcomeFollowUpTexts(messages(welcomeLocale)), mayRun);
            await change(row => {
              row.welcomeMessageId = receipt.messageId;
              if (welcomeChatId) row.welcomeChatId = welcomeChatId;
              row.phase = "updating_confirmation";
              delete row.welcomeNextAt;
              delete row.errorCode;
            }, mayRun);
          } else {
            await change(row => {
              if (receipt.kind === "unknown") row.errorCode = "WELCOME_RECEIPT_UNKNOWN";
              row.welcomeNextAt = new Date(now() + Math.max(5000, receipt.kind === "rate_limited" ? receipt.retryAfterMs ?? 0 : 0)).toISOString();
            }, mayRun);
            return;
          }
        }
      }

      const reportFailure = needsWelcomeFailureCard(op);
      if ((!reportFailure && (op.phase !== "updating_confirmation" || !op.welcomeMessageId)) ||
          !op.confirmationMessageId || (op.confirmationNextAt ?? 0) > now() ||
          !mayRun() || legacy.provisionRegistrationPending(op.id)) return;
      const locale = legacy.locale();
      const card = reportFailure
        ? setupWelcomeFailureCard(locale, op.errorCode!, op.name, op.appId)
        : setupResultCard({ locale, state: "created", name: op.name, appId: op.appId });
      const result = await legacy.finishProvisionCard(op.managerAppId, op.confirmationMessageId, card, mayRun);
      if (result?.kind !== "dispatched" || !mayRun()) return;
      const receipt = result.result;
      if (receipt.kind === "rate_limited") {
        await change(row => {
          row.confirmationNextAt = now() + Math.max(5000, receipt.retryAfterMs ?? 0);
        }, mayRun);
      } else if (receipt.kind === "sent") {
        await change(row => {
          delete row.confirmationNextAt;
          if (reportFailure) row.welcomeFailureReported = true;
          else { row.phase = "complete"; delete row.errorCode; }
        }, mayRun);
      } else if (!reportFailure && op.errorCode !== "CONFIRMATION_UPDATE_FAILED") {
        await change(row => { row.errorCode = "CONFIRMATION_UPDATE_FAILED"; }, mayRun);
      }
    } finally {
      if (!keepWelcomeHold) { heldWelcomeApps.delete(appId); app.connection.setWelcomeHold(false); }
    }
  }

  const REFRESH_RETRY_DELAYS = [100, 250, 500];
  let refreshRetryTimer: ReturnType<typeof setTimeout> | undefined;
  let refreshRetryAttempt = 0;

  function clearRefreshRetry() {
    if (refreshRetryTimer !== undefined) {
      clearTimeout(refreshRetryTimer);
      refreshRetryTimer = undefined;
    }
  }

  function triggerRefreshProvisioning(fromRetry = false) {
    if (disposed) return;
    if (!fromRetry) {
      clearRefreshRetry();
      refreshRetryAttempt = 0;
    }
    void refreshProvisioning().then(() => {
      clearRefreshRetry();
      refreshRetryAttempt = 0;
    }, () => {
      logDiagnostic("INTERNAL", { operation: "bot.verifyProvision" });
      if (disposed || refreshRetryAttempt >= REFRESH_RETRY_DELAYS.length) return;
      const waitMs = REFRESH_RETRY_DELAYS[refreshRetryAttempt++];
      clearRefreshRetry();
      refreshRetryTimer = setTimeout(() => {
        refreshRetryTimer = undefined;
        triggerRefreshProvisioning(true);
      }, waitMs);
      refreshRetryTimer.unref();
    });
  }

  function refreshProvisioning() {
    return provisioning.run(async () => {
      const startup = await prepare();
      if (disposed || !startup.managementAvailable) { releaseHeldWelcomes(); return; }
      const manager = managerIdentity();
      if (!manager) { releaseHeldWelcomes(); return; }
      const activeHeld = new Set<string>();
      for (const op of Object.values(operations.get().operations)) {
        if (!op.appId || !op.managerVerifiedAt || op.managerAppId !== manager.appId ||
            op.managerOwnerOpenId !== manager.openId || op.managerVerifiedAt !== manager.verifiedAt) continue;
        const appId = op.appId;
        const managerGeneration = legacy.provisionGeneration?.();
        const sameSource = () => {
          const identity = managerIdentity();
          const row = operations.get().operations[op.id];
          return !disposed && legacy.provisionGeneration?.() === managerGeneration &&
            identity?.appId === op.managerAppId && identity.openId === op.managerOwnerOpenId &&
            identity.verifiedAt === op.managerVerifiedAt && row?.appId === appId &&
            row.managerAppId === op.managerAppId && row.managerOwnerOpenId === op.managerOwnerOpenId &&
            row.managerVerifiedAt === op.managerVerifiedAt && row.creatorOpenId === op.creatorOpenId &&
            row.agentOwnerOpenId === op.agentOwnerOpenId && row.confirmationMessageId === op.confirmationMessageId &&
            !row.confirmationClosedReason;
        };
        if (activationPhases.has(op.phase) || needsWelcomeFailureCard(op)) {
          const app = roles.get(appId);
          if (!app || startup.repair[appId] || !op.creatorOpenId || !op.confirmationMessageId || !sameSource()) continue;
          activeHeld.add(appId);
          await app.actions.run(async () => {
            await app.storage.state.load();
            if (sameSource()) await activateProvision(op, app, sameSource);
          });
          continue;
        }
        if (op.phase !== "verifying_owner") continue;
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
          const storage = legacy.takeProvisionStorage(op.appId) ?? storageFor(op.appId);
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
        await withIdentityLock(() => bindProvisionOwner(operations, app.storage.state, op.id,
          deps.clock ? deps.clock.now() : new Date().toISOString(), authorized, () => disposed));
        if (disposed) return;
        await app.actions.run(async () => {
          if (!authorized()) return;
          if (op.confirmationMessageId) {
            activeHeld.add(op.appId!);
            if (sameSource() && !legacy.provisionRegistrationPending?.(op.id)) await activateProvision(op, app!, sameSource);
            return;
          }
          if (app!.connection.status().mode === "verification" && app!.connection.status().connection === "ready") {
            await app!.connection.stop();
            if (!authorized()) return;
          }
          await app!.connection.start(authorized);
        });
        if (disposed) return;
      }
      releaseHeldWelcomes(id => !activeHeld.has(id));
    });
  }

  let starting: Promise<void> | undefined;
  async function startAll() {
    if (disposed) throw new UserFacingError("STOPPED");
    const startup = legacy.start();
    const startingRoles = prepare().then(() => Promise.all([...roles].map(([appId, app]) =>
      app.actions.run(async () => {
        if (isImport(appId) && importService?.connectionPolicy(appId) === "verification-only" && deps.importExternal) {
          try { await startImportVerification(importService, app); }
          catch { logDiagnostic("INTERNAL", { operation: "bots.importStopUnconfirmed" }); }
          return;
        }
        if (!mayStartExistingRole(appId)) return;
        if (isImport(appId)) {
          try { await confirmImportStopped(appId); }
          catch { logDiagnostic("INTERNAL", { operation: "bots.importStopUnconfirmed" }); return; }
        }
        await app.connection.start(() => mayStartExistingRole(appId));
      }))));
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

  async function readRoleDashboardStatus(appId: string): Promise<{
    pendingApprovals: number;
    inFlightTasks: number;
    sessionClosed: boolean;
    provider?: string;
    modeId?: string;
  }> {
    const item = catalog.get().apps[appId];
    if (!item || !item.enabled) return { pendingApprovals: 0, inFlightTasks: 0, sessionClosed: false };
    const entry = roles.get(appId);
    const activity = entry
      ? await entry.connection.readDashboardStatus()
      : { pendingApprovals: 0, inFlightTasks: 0, sessionClosed: false };
    const op = Object.values(operations.get().operations).find(row => row.appId === appId && row.phase === "complete");
    let provider = op?.provider;
    let modeId = op?.modeId;
    if (item.target) {
      const live = await within(botSettingsPort.readConfig(item.target.agentId), 1000, lifetime.signal).catch(() => null);
      if (live?.provider?.trim()) provider = live.provider.trim();
      if (live?.modeId?.trim()) modeId = live.modeId.trim();
    }
    return {
      ...activity,
      ...(provider ? { provider } : {}),
      ...(modeId ? { modeId } : {}),
    };
  }

  /** P026-G1: read-only summary of all managed role bots' dashboard statuses (no mutations). */
  async function readBotStatuses() {
    await prepare();
    const apps = Object.values(startupResult?.managementAvailable ? catalog.get().apps : startupResult?.ready ?? {});
    const inputs: BotDashboardInput[] = await Promise.all(apps.map(async roleItem => {
      const conn = status(roleItem.appId);
      const connectionStatus = conn && "repair" in conn && conn.repair
        ? "repair" as const
        : conn?.connection === "ready" && "mode" in conn && conn.mode !== "verified"
        ? "repair" as const
        : conn?.connection === "ready" ? "online" as const : "error" as const;
      const activity = roleItem.enabled
        ? await readRoleDashboardStatus(roleItem.appId)
        : { pendingApprovals: 0, inFlightTasks: 0, sessionClosed: false };
      return {
        appId: roleItem.appId,
        name: roleItem.name,
        enabled: roleItem.enabled,
        connectionStatus,
        pendingApprovals: activity.pendingApprovals,
        inFlightTasks: activity.inFlightTasks,
        sessionClosed: activity.sessionClosed,
      };
    }));
    return summarizeBotStatuses(inputs);
  }

  async function setEnabled(appId: string, enabled: boolean) {
    if (disposed) throw new UserFacingError("STOPPED");
    const startup = await prepare();
    const app = roles.get(appId);
    if (isImport(appId) && !allowsRoleStart(appId)) throw new Error("Import requires maintenance");
    if (disposed || !app || !startup.managementAvailable) throw new UserFacingError("STOPPED");
    // A disable queued behind startup must still prevent that startup opening a socket.
    if (!enabled) app.pendingDisables++;
    await app.actions.run(async () => {
      try {
        const checkActive = () => {
          if (disposed) throw new UserFacingError("STOPPED");
          if (!allowsRoleStart(appId)) throw new Error("Import requires maintenance");
        };
        if (enabled) await confirmImportStopped(appId);
        if (enabled && isImport(appId)) {
          try {
            await startReady(app.connection, () => !disposed && !app.pendingDisables && allowsRoleStart(appId));
            await catalog.update(draft => {
              checkActive();
              if (app.pendingDisables) throw new UserFacingError("STOPPED");
              draft.apps[appId].enabled = true;
            }, checkActive);
          } catch (error) {
            await app.connection.stopAndConfirm();
            throw error;
          }
          app.connection.kick();
          return;
        }
        await catalog.update(draft => {
          checkActive();
          draft.apps[appId].enabled = enabled;
        }, checkActive);
        if (!enabled) releaseWelcomeHold(appId);
        if (disposed) return;
        if (enabled && mayStartExistingRole(appId)) await app.connection.start(() => mayStartExistingRole(appId));
        else if (isImport(appId)) await app.connection.stopAndConfirm();
        else await app.connection.stop();
      } finally {
        if (!enabled) app.pendingDisables--;
      }
    });
    if (enabled && !disposed) await refreshProvisioning();
  }

  function dispose() {
    disposed = true;
    lifetime.abort();
    clearRefreshRetry();
    if (provisioningTimer) clearInterval(provisioningTimer);
    if (disposal) return disposal;
    const completing = retirement ??= (async () => {
      // A retry must wait for every branch in the preceding attempt.
      if (previousCleanup) await previousCleanup;
      const prepared = Promise.resolve(preparation).catch(() => {});
      // Fence writers before waiting for preparation, startup or provisioning.
      const branches = [catalog.close(), provisioning.drain(),
        ...[...appStorage.values()].map(storage => storage.state.close()),
        ...[...roles.values()].map(async app => {
          await app.connection.stop();
          await app.actions.drain();
          await app.connection.dispose();
        }),
        prepared.then(() => importService?.close()),
        prepared.then(() => identityWrites.drain()),
        prepared.then(() => managementService?.close()),
        prepared.then(() => legacy.dispose())];
      const settlement = Promise.allSettled(branches).then(results => {
        const failures = results.filter(result => result.status === "rejected").length;
        if (failures) logDiagnostic("INTERNAL", { operation: "bots.cleanupBranches", failures });
      });
      previousCleanup = settlement;
      await Promise.all(branches);
      await settlement;
      if (previousCleanup === settlement) previousCleanup = undefined;
      await Promise.all([catalog.drain(), operations.drain(), ownerUnion.drain(), legacyStorage?.drain()]);
      await Promise.all([operations.close(), ownerUnion.close(), legacyStorage?.close(), ...[...appStorage.values()].map(storage => storage.close())]);
      await releaseRoot?.();
    })().catch(error => { retirement = undefined; disposal = undefined; logDiagnostic("INTERNAL", { operation: "bots.retire" }); throw error; });
    // Keep the root/application leases until every old writer and socket has
    // actually retired, even when the host's cleanup deadline has elapsed.
    const timeout = Symbol("cleanup-timeout");
    let timer: ReturnType<typeof setTimeout> | undefined;
    const budget = new Promise<typeof timeout>(resolve => { timer = setTimeout(() => resolve(timeout), 1700); });
    return disposal = (async () => {
      try {
        if (await Promise.race([completing, budget]) === timeout) {
          disposal = undefined;
          logDiagnostic("INTERNAL", { operation: "bots.disposeTimeout" });
        }
      } finally { if (timer) clearTimeout(timer); }
    })().catch(error => { disposal = undefined; throw error; });
  }

  function mediaToolsFor(agentId: string) {
    return [...roles.values()].flatMap(({ connection }) => {
      const tool = connection.mediaToolFor(agentId);
      return tool ? [tool] : [];
    });
  }

  function f7ToolsFor(agentId: string) {
    return [...roles.values()].flatMap(({ connection }) => {
      const tool = connection.f7ToolFor(agentId);
      return tool ? [tool] : [];
    });
  }

  function noticeToolsFor(agentId: string) {
    return [...roles.values()].flatMap(({ connection }) => {
      const tool = connection.noticeToolFor(agentId);
      return tool ? [tool] : [];
    });
  }

  return { legacy, roleOwned, start: () => starting ??= startAll(), status, readBotStatuses, setEnabled, dispose, mediaToolsFor, f7ToolsFor, noticeToolsFor,
    f6For: (appId: string) => { const role = roles.get(appId); if (!role) throw new UserFacingError("NOT_CONFIGURED"); return role.connection.f6; }, refreshProvisioning, imports,
    async management() { await prepare(); if (!managementService || disposed || !startupResult?.managementAvailable) throw new UserFacingError("STOPPED"); return managementService; },
    managementAvailable: () => startupResult?.managementAvailable === true };
}
