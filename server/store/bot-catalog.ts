import { access } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { AppIdSchema, PluginStateSchema } from "../../shared/state.ts";
import { BotCatalogSchema, RoleBotSchema, type BotCatalog } from "../../shared/bots.ts";
import { WriteChain } from "./chain.ts";
import { atomicWrite, readJsonStrict, StateWriteFence, STORE_RENAME_DELAYS, StoreCorruptError } from "./files.ts";
import { appDataRoot, assembleStorage, ensureDir } from "./paths.ts";
import { readAppSecret } from "./secret-store.ts";
import { StateStore } from "./state-store.ts";
import { BotOperationsStore, type BotOperations } from "./bot-operations.ts";
import type { Approval, PluginState } from "../../shared/state.ts";
import { resumable } from "../core/jobs.ts";

export const ACTIVE_APPROVAL_STATES = new Set<Approval["state"]>(["sending", "open", "answering"]);

export { appDataRoot } from "./paths.ts";

const catalogEnvelope = z.object({
  version: z.literal(2), legacy: z.object({ layout: z.literal("root") }).strict().nullable(),
  apps: z.record(z.string(), z.unknown()),
}).strict();

export function applicationConflicts(legacyAppId: string | null, appIds: string[]): Set<string> {
  const counts = new Map<string, number>();
  for (const id of appIds) counts.set(id.toLowerCase(), (counts.get(id.toLowerCase()) ?? 0) + 1);
  return new Set(appIds.filter(id => counts.get(id.toLowerCase())! > 1 || id.toLowerCase() === legacyAppId?.toLowerCase()));
}

function isReadFailure(error: unknown): boolean {
  return error instanceof StoreCorruptError || (error instanceof Error && "code" in error && typeof error.code === "string");
}

// Read each role separately without rewriting any unrecognized or damaged entry.
// Management remains read-only until the complete index can be safely edited.
export async function loadStartup(root: string, now = Date.now, { deferCatalogMigration = false } = {}) {
  const legacy = assembleStorage(root);
  try { return await loadStartupWithLegacy(root, legacy, now, deferCatalogMigration); }
  catch (error) { await legacy.close(); throw error; }
}

async function loadStartupWithLegacy(root: string, legacy: ReturnType<typeof assembleStorage>, now: () => number, deferCatalogMigration: boolean) {
  await legacy.state.load();
  const ready: BotCatalog["apps"] = Object.create(null);
  const repair: Record<string, string> = Object.create(null);
  let raw: z.infer<typeof catalogEnvelope> | null;
  try {
    raw = await readJsonStrict(join(root, "bots.v2.json"), catalogEnvelope);
  } catch (error) {
    if (isReadFailure(error)) return { legacy, ready, repair, managementAvailable: false };
    throw error;
  }
  if (!raw) {
    if (!deferCatalogMigration) {
      const catalog = new BotCatalogStore({ root });
      try { await catalog.load(); }
      finally { await catalog.close(); }
    }
    return { legacy, ready, repair, managementAvailable: true };
  }
  let legacyAppId: string | null = null;
  let legacyUnknown = false;
  try {
    const credentials = await readAppSecret(root);
    if (credentials && !AppIdSchema.safeParse(credentials.appId).success) legacyUnknown = true;
    else legacyAppId = credentials?.appId ?? null;
  } catch (error) {
    if (!isReadFailure(error)) throw error;
    legacyUnknown = true;
  }
  const validRoles = new Map<string, BotCatalog["apps"][string]>();
  for (const [key, value] of Object.entries(raw.apps)) {
    const role = RoleBotSchema.safeParse(value);
    if (AppIdSchema.safeParse(key).success && role.success && role.data.appId === key) validRoles.set(key, role.data);
  }
  const conflicts = applicationConflicts(legacyAppId, [...validRoles.keys()]);
  const operations = new BotOperationsStore({ root });
  let reservations: BotOperations;
  try { await operations.load(); reservations = operations.get(); }
  catch (error) {
    if (!isReadFailure(error)) throw error;
    for (const key of Object.keys(raw.apps)) repair[key] = "operations";
    return { legacy, ready, repair, managementAvailable: false };
  } finally { await operations.close(); }
  const candidates = new Map<string, BotCatalog["apps"][string]>();
  for (const key of Object.keys(raw.apps)) {
    const role = validRoles.get(key);
    if (!role || conflicts.has(key) || legacyUnknown) {
      repair[key] = "identity";
      continue;
    }
    const roleRoot = appDataRoot(root, key);
    const state = new StateStore({ root: roleRoot });
    try {
      const credentials = await readAppSecret(roleRoot);
      if (credentials && credentials.appId !== key) {
        repair[key] = "identity";
        continue;
      }
      await state.load();
      candidates.set(key, role);
    } catch (error) {
      if (!isReadFailure(error)) throw error;
      repair[key] = "storage";
    } finally {
      await state.close();
    }
  }
  const legacyOccupied = legacyAgents(legacy.state.get(), now());
  const targetCounts = new Map<string, number>();
  for (const role of candidates.values()) {
    if (role.target) targetCounts.set(role.target.agentId, (targetCounts.get(role.target.agentId) ?? 0) + 1);
  }
  for (const [key, role] of candidates) {
    const targetAgent = role.target?.agentId;
    const claims = new Set([targetAgent, ...Object.values(reservations.operations)
      .filter(op => op.appId === key).map(op => op.plannedAgentId)].filter((agent): agent is string => agent !== undefined));
    if ([...claims].some(agent => legacyOccupied.has(agent) ||
      (targetCounts.get(agent) ?? 0) > (agent === targetAgent ? 1 : 0) ||
      Object.values(reservations.operations).some(op => op.plannedAgentId === agent && op.appId !== key))) {
      repair[key] = "agent";
      continue;
    }
    ready[key] = role;
  }
  return { legacy, ready, repair, managementAvailable: Object.keys(repair).length === 0 };
}
async function exists(path: string): Promise<boolean> {
  try { await access(path); return true; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; throw error; }
}
export class BotCatalogStore {
  private readonly root: string;
  private readonly path: string;
  private readonly chain = new WriteChain();
  private readonly fence: StateWriteFence;
  private catalog: BotCatalog | null = null;
  constructor({ root }: { root: string }) {
    this.root = root;
    this.path = join(root, "bots.v2.json");
    this.fence = new StateWriteFence(this.path);
  }
  private async reload() {
    await this.fence.beforeLoad();
    const existing = await readJsonStrict(this.path, BotCatalogSchema);
    this.fence.assertOpen();
    if (existing) { this.catalog = existing; return; }
    const statePath = join(this.root, "state.json");
    const hasState = await exists(statePath);
    const hasSecret = await exists(join(this.root, "secrets", "app.json"));
    if (hasState) await readJsonStrict(statePath, PluginStateSchema);
    const next: BotCatalog = { version: 2, legacy: hasState || hasSecret ? { layout: "root" } : null, apps: {} };
    if (next.legacy) {
      await ensureDir(this.root);
      await atomicWrite(this.path, JSON.stringify(next), this.fence, () => this.fence.assertOpen(), { renameDelays: STORE_RENAME_DELAYS });
    }
    this.fence.assertOpen();
    this.catalog = next;
  }
  load(): Promise<void> {
    return this.chain.run(async () => {
      try { await this.reload(); } catch (error) { this.catalog = null; throw error; }
    });
  }
  get(): BotCatalog {
    if (!this.catalog) throw new Error("Catalog has not been loaded");
    return structuredClone(this.catalog);
  }
  update(mutator: (draft: BotCatalog) => void, beforePublish?: () => void): Promise<BotCatalog> {
    return this.chain.run(async () => {
      this.fence.assertOpen();
      if (!this.catalog) await this.reload();
      const draft = this.get();
      const result: unknown = mutator(draft);
      if (typeof (result as PromiseLike<unknown> | null)?.then === "function") {
        void Promise.resolve(result).catch(() => {});
        throw new Error("Catalog mutators must be synchronous");
      }
      const next = BotCatalogSchema.parse(draft);
      await ensureDir(this.root);
      await atomicWrite(this.path, JSON.stringify(next), this.fence, beforePublish, { renameDelays: STORE_RENAME_DELAYS });
      this.fence.assertOpen();
      this.catalog = next;
      return this.get();
    });
  }
  close(): Promise<void> { return this.fence.close(); }
  drain(): Promise<void> { return this.chain.drain(); }
}

const ownershipQueues = new WeakMap<BotCatalogStore, { chain: WriteChain; legacy: StateStore; operations: BotOperationsStore; pending: Map<string, number> }>();
const legacyOperations = new WeakMap<StateStore, BotOperationsStore>();

// The runtime must use the same loaded store that ownership checks consult.
export function operationsForLegacy(legacy: StateStore): BotOperationsStore | undefined {
  return legacyOperations.get(legacy);
}

export function legacyAgents(state: PluginState, now = Date.now()): Set<string> {
  const agents = new Set(state.bindings.map(binding => binding.agentId));
  for (const pairing of state.pairings) {
    const expiry = Date.parse(pairing.expiresAt);
    if (!Number.isFinite(expiry) || expiry > now) agents.add(pairing.agentId);
  }
  for (const operation of state.groupCreations) {
    if (["creating", "checking_member", "needs_reconciliation"].includes(operation.state)) agents.add(operation.agentId);
  }
  for (const slot of state.roleFollow?.slots ?? []) agents.add(slot.agentId);
  for (const approval of state.approvals) {
    if (ACTIVE_APPROVAL_STATES.has(approval.state)) agents.add(approval.agentId);
  }
  for (const job of resumable(state)) {
    if (job.stoppedAt === undefined && job.legacyResult === undefined) agents.add(job.agentId);
  }
  for (const job of state.jobs) {
    if (job.reply?.code === "SEND_UNCERTAIN" ||
        (job.legacyResult !== undefined && !job.turnEnded && !job.stoppedAt && !job.supersededBy)) agents.add(job.agentId);
  }
  return agents;
}

// All ownership-affecting legacy and role writes must use this coordinator.
// The enclosing runtime must provide one coordinator for the shared stores.
export class AgentOwnership {
  private readonly chain: WriteChain;
  private readonly now: () => number;
  private readonly pending: Map<string, number>;
  private readonly stores: { catalog: BotCatalogStore; legacy: StateStore; operations: BotOperationsStore };
  constructor(
    stores: { catalog: BotCatalogStore; legacy: StateStore; operations: BotOperationsStore; now?: () => number },
    roles: () => BotCatalog["apps"] = () => stores.catalog.get().apps,
    reservations: () => BotOperations = () => stores.operations.get(),
  ) {
    if (!stores.operations) throw new Error("Operations store is required");
    const existing = ownershipQueues.get(stores.catalog);
    if (existing && existing.legacy !== stores.legacy) throw new Error("Catalog already has a different legacy store");
    if (existing && existing.operations !== stores.operations) throw new Error("Catalog already has a different operations store");
    const attached = legacyOperations.get(stores.legacy);
    if (attached && attached !== stores.operations) throw new Error("Legacy already has a different operations store");
    const queue = existing ?? { chain: new WriteChain(), legacy: stores.legacy, operations: stores.operations, pending: new Map<string, number>() };
    ownershipQueues.set(stores.catalog, queue);
    legacyOperations.set(stores.legacy, stores.operations);
    this.chain = queue.chain;
    this.pending = queue.pending;
    this.stores = stores;
    this.now = stores.now ?? Date.now;
    if (!existing) stores.legacy.coordinateUpdates((mutator, write) =>
      this.writeLegacy(mutator, write, roles, reservations));
  }

  isRoleOwned(agentId: string): boolean {
    return this.pending.has(agentId) || Object.values(this.stores.catalog.get().apps).some(role => role.target?.agentId === agentId) ||
      Object.values(this.stores.operations.get().operations).some(op => op.plannedAgentId === agentId);
  }

  holdRoleAgent(agentId: string): () => void {
    this.pending.set(agentId, (this.pending.get(agentId) ?? 0) + 1);
    return () => {
      const count = this.pending.get(agentId)!;
      if (count === 1) this.pending.delete(agentId); else this.pending.set(agentId, count - 1);
    };
  }

  assignRole(appId: string, target: import("../../shared/bots.ts").BotCatalog["apps"][string]["target"], expected?: BotCatalog["apps"][string], assertCurrent?: () => void): Promise<BotCatalog> {
    const release = target ? this.holdRoleAgent(target.agentId) : () => {};
    return this.chain.run(() => this.stores.catalog.update(draft => {
      assertCurrent?.();
      const bot = draft.apps[appId];
      if (!bot) throw new Error("Unknown application");
      if (expected && JSON.stringify(bot) !== JSON.stringify(expected)) throw new Error("Stale application");
      if (target) {
        if (legacyAgents(this.stores.legacy.get(), this.now()).has(target.agentId)) throw new Error("Agent is occupied");
        if (Object.values(this.stores.operations.get().operations).some(op => op.plannedAgentId === target.agentId && op.appId !== appId)) throw new Error("Agent is occupied");
        for (const [otherId, other] of Object.entries(draft.apps)) {
          if (otherId !== appId && other.target?.agentId === target.agentId) throw new Error("Agent is occupied");
        }
      }
      bot.target = target;
    }, assertCurrent)).finally(release);
  }

  updateLegacy(mutator: (draft: PluginState) => void): Promise<PluginState> {
    return this.stores.legacy.update(mutator);
  }

  private writeLegacy(
    mutator: (draft: PluginState) => void,
    write: StateStore["update"],
    roles: () => BotCatalog["apps"],
    reservations: () => BotOperations,
  ): Promise<PluginState> {
    return this.chain.run(() => write(draft => {
      const now = this.now();
      const before = legacyAgents(draft, now);
      const result: unknown = mutator(draft);
      if (typeof (result as PromiseLike<unknown> | null)?.then === "function") {
        void Promise.resolve(result).catch(() => {});
        throw new Error("Ownership mutators must be synchronous");
      }
      const agents = legacyAgents(draft, now);
      for (const agent of before) agents.delete(agent);
      if (!agents.size) return;
      for (const operation of Object.values(reservations().operations)) {
        if (operation.plannedAgentId && agents.has(operation.plannedAgentId)) throw new Error("Agent is occupied");
      }
      for (const bot of Object.values(roles())) {
        if (bot.target && agents.has(bot.target.agentId)) throw new Error("Agent is occupied");
      }
    }));
  }

  updateOperations(mutator: (draft: BotOperations) => void, assertCurrent?: () => void): Promise<BotOperations> {
    const operations = this.stores.operations;
    return this.chain.run(async () => {
      const releases: (() => void)[] = [];
      try {
        return await operations.update(draft => {
          assertCurrent?.();
          const result: unknown = mutator(draft);
          if (typeof (result as PromiseLike<unknown> | null)?.then === "function") {
            void Promise.resolve(result).catch(() => {});
            throw new Error("Ownership mutators must be synchronous");
          }
          for (const op of Object.values(draft.operations)) {
            if (op.plannedAgentId) releases.push(this.holdRoleAgent(op.plannedAgentId));
          }
          const seen = new Set<string>();
          const legacy = legacyAgents(this.stores.legacy.get(), this.now());
          const roles = this.stores.catalog.get().apps;
          for (const operation of Object.values(draft.operations)) {
            const agent = operation.plannedAgentId;
            if (!agent) continue;
            if (seen.has(agent) || legacy.has(agent) || Object.entries(roles).some(([id, role]) => id !== operation.appId && role.target?.agentId === agent)) throw new Error("Agent is occupied");
            seen.add(agent);
          }
        }, assertCurrent);
      } finally {
        for (const release of releases) release();
      }
    });
  }
}
