import { createHash, randomBytes } from "node:crypto";
import { join } from "node:path";
import { z } from "zod";
import type { BotCatalog } from "../../shared/bots.ts";
import { RoleTargetSchema } from "../../shared/bots.ts";
import type { BotCatalogStore, AgentOwnership } from "../store/bot-catalog.ts";
import { atomicWrite, readJsonStrict, StateWriteFence, STORE_RENAME_DELAYS } from "../store/files.ts";
import { ensureDir } from "../store/paths.ts";
import { appDataRoot } from "../store/paths.ts";
import { deleteAppSecret } from "../store/secret-store.ts";
import { WriteChain } from "../store/chain.ts";
import type { ManagementRow, ManagementStatus } from "./management-cards.ts"; import { classifyBotDashboardStatus, sortDashboardRows } from "./management-dashboard.ts";

type Role = BotCatalog["apps"][string];
export type ManagementContext = { managerAppId: string; ownerOpenId: string; chatId: string; messageId: string; privateChat: boolean; verifiedAt?: string };
export interface ManagementRuntime {
  isActive?(): boolean;
  authorize(context: ManagementContext): Promise<boolean>;
  canEnable?(appId: string, context: ManagementContext): boolean;
  assertAction?(appId: string, action: "delete" | "rebind"): void;
  removeCredentials?(appId: string): Promise<unknown>;
  status(appId: string): Promise<ManagementStatus>; dashboardStatus?(appId: string): Promise<{ pendingApprovals: number; inFlightTasks: number; sessionClosed: boolean; provider?: string; modeId?: string }>;
  modelName(agentId: string): Promise<string>;
  inFlightTasks(appId: string): Promise<string[]>;
  stopInFlight(appId: string, tasks: string[]): Promise<void>;
  validateEnable(appId: string): Promise<void>;
  start(appId: string, mayStart: () => boolean): Promise<void>;
  stop(appId: string): Promise<void>;
  retire(appId: string): Promise<void>;
  forget(appId: string): Promise<void>;
  withQuiesced<T>(appId: string, work: () => Promise<T>): Promise<T>;
}
type Options = { root: string; catalog: BotCatalogStore; ownership: AgentOwnership; runtime: ManagementRuntime };
const fingerprint = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const revision = () => randomBytes(24).toString("hex");
const sameContext = (a: ManagementContext, b: ManagementContext) => a.managerAppId === b.managerAppId && a.ownerOpenId === b.ownerOpenId && a.chatId === b.chatId && a.messageId === b.messageId && a.privateChat === b.privateChat && a.verifiedAt === b.verifiedAt;
export const roleGeneration = (role: Role) => fingerprint(role);
const contextSchema = z.object({ managerAppId: z.string().min(1), ownerOpenId: z.string().min(1), chatId: z.string().min(1), messageId: z.string().min(1), privateChat: z.literal(true), verifiedAt: z.string().min(1).optional() }).strict();
const operationSchema = z.object({ token: z.string().regex(/^[a-f0-9]{48}$/), action: z.enum(["disable", "delete"]), appId: z.string().min(1),
  generation: z.string().regex(/^[a-f0-9]{64}$/), disabledGeneration: z.string().regex(/^[a-f0-9]{64}$/), disabledRevision: z.string().regex(/^[a-f0-9]{48}$/),
  context: contextSchema.optional(), local: z.literal(true).optional(), confirmationMessageId: z.string().min(1).optional(), expires: z.number().int(), inFlight: z.boolean(), inFlightTasks: z.array(z.string().min(1)).optional(),
  state: z.enum(["pending", "running", "cleaned", "done", "cancelled"]) }).strict().refine(op => (op.local === true) !== (op.context !== undefined));
const journalLimit = 10000;
const journalSchema = z.object({ version: z.literal(1), operations: z.array(operationSchema).max(journalLimit) }).strict();
type Journal = z.infer<typeof journalSchema>;
const active = new WeakMap<BotCatalogStore, object>();

export class ManagementService {
  private readonly options: Options;
  private readonly chain = new WriteChain();
  private readonly fence: StateWriteFence;
  private accepting = false;
  private closing: Promise<void> | undefined;
  private journal: Journal | undefined;
  private readonly pages = new Map<string, { context: ManagementContext; version: string; offset: number; expires: number }>();
  constructor(options: Options) { this.options = options; this.fence = new StateWriteFence(join(options.root, "management.v1.json")); }
  async load() {
    if (this.journal || active.has(this.options.catalog)) throw new Error("Management service already active");
    active.set(this.options.catalog, this);
    try { await this.fence.beforeLoad(); this.journal = await readJsonStrict(join(this.options.root, "management.v1.json"), journalSchema) ?? { version: 1, operations: [] }; this.fence.assertOpen(); this.accepting = true; }
    catch (error) { if (active.get(this.options.catalog) === this) active.delete(this.options.catalog); throw error; }
  }
  close() {
    this.accepting = false;
    return this.closing ??= (async () => { await this.fence.close(); await this.chain.drain(); this.journal = undefined; if (active.get(this.options.catalog) === this) active.delete(this.options.catalog); })().catch(error => { this.closing = undefined; throw error; });
  }
  private assertActive() { if (!this.accepting || this.options.runtime.isActive?.() === false) throw new Error("Management service stopped"); }
  private getJournal(): Journal { if (!this.journal) throw new Error("Management service not loaded"); return this.journal; }
  private async save(journal: Journal) {
    this.assertActive();
    const next = journalSchema.parse(journal);
    await ensureDir(this.options.root);
    await atomicWrite(join(this.options.root, "management.v1.json"), JSON.stringify(next), this.fence, undefined, { renameDelays: STORE_RENAME_DELAYS });
    this.assertActive();
    this.journal = next;
  }
  private role(context: ManagementContext, appId: string): Role {
    const role = this.options.catalog.get().apps[appId];
    if (!role || role.managedBy.appId !== context.managerAppId || role.managedBy.openId !== context.ownerOpenId) throw new Error("Unknown application");
    return role;
  }
  private operation(token: string) {
    const operation = this.getJournal().operations.find(op => op.token === token);
    if (!operation) throw new Error("Unknown confirmation");
    return operation;
  }
  private assertIdle(appId: string) {
    if (this.getJournal().operations.some(op => op.appId === appId && (op.state === "running" || op.state === "cleaned"))) throw new Error("Application operation needs recovery");
  }
  private modelName(role: Role) { return role.target ? this.options.runtime.modelName(role.target.agentId) : Promise.resolve("-"); }
  async prepare(context: ManagementContext, action: "disable" | "delete", appId: string, generation: string) {
    return this.chain.run(async () => {
      await this.authorize(context);
      if (action === "delete") this.options.runtime.assertAction?.(appId, action);
      this.assertIdle(appId);
      const role = this.role(context, appId);
      if (roleGeneration(role) !== generation) throw new Error("Stale application");
      const inFlightTasks = await this.options.runtime.inFlightTasks(appId);
      await this.authorize(context);
      if (roleGeneration(this.role(context, appId)) !== generation) throw new Error("Stale application");
      const inFlight = inFlightTasks.length > 0;
      const token = randomBytes(24).toString("hex");
      const next = structuredClone(this.getJournal());
      // Retain every recoverable operation and unexpired pending confirmation.
      // At capacity, remove expired pending entries first, then oldest terminal entries.
      if (next.operations.length >= journalLimit) {
        const now = Date.now();
        next.operations = next.operations.filter(op => op.state !== "pending" || op.expires > now);
        while (next.operations.length >= journalLimit) {
          const terminal = next.operations.findIndex(op => op.state === "done" || op.state === "cancelled");
          if (terminal < 0) throw new Error("Management confirmation capacity exhausted");
          next.operations.splice(terminal, 1);
        }
      }
      const disabledRevision = revision();
      next.operations.push({ token, action, appId, generation, disabledRevision, disabledGeneration: roleGeneration({ ...role, enabled: false, managementRevision: disabledRevision }), context: { ...context, privateChat: true }, expires: Date.now() + 15 * 60_000, inFlight, inFlightTasks, state: "pending" });
      await this.save(next);
      return { token, inFlight, inFlightCount: inFlightTasks.length };
    });
  }
  async bindConfirmation(context: ManagementContext, token: string, messageId: string) {
    return this.chain.run(async () => {
      await this.authorize(context);
      const op = this.operation(token);
      if (!op.context || !sameContext(op.context, context) || op.state !== "pending" || op.expires <= Date.now() || !messageId || op.confirmationMessageId) throw new Error("Invalid confirmation binding");
      const next = structuredClone(this.getJournal());
      next.operations.find(item => item.token === token)!.confirmationMessageId = messageId;
      await this.save(next);
    });
  }
  /** P026-G-R05: read original action and target name for a persisted confirmation token without mutating state. */
  async inspectConfirmation(
    context: ManagementContext,
    token: string,
  ): Promise<{ action: "disable" | "delete"; appId: string; name: string } | null> {
    await this.authorize(context);
    const op = this.getJournal().operations.find(item => item.token === token);
    if (!op || !op.context || !op.confirmationMessageId) return null;
    if (!sameContext(op.context, { ...context, messageId: op.context.messageId }) || context.messageId !== op.confirmationMessageId) {
      return null;
    }
    if (op.state === "cancelled" || op.state === "done") return null;
    const role = this.options.catalog.get().apps[op.appId];
    if (op.state === "pending") {
      if (op.expires <= Date.now()) return null;
      if (!role || role.managedBy.appId !== context.managerAppId || role.managedBy.openId !== context.ownerOpenId || roleGeneration(role) !== op.generation) {
        return null;
      }
      return { action: op.action, appId: op.appId, name: role.name };
    }
    return { action: op.action, appId: op.appId, name: role?.name ?? "" };
  }
  async confirm(context: ManagementContext, token: string) {
    return this.chain.run(async () => {
      await this.authorize(context);
      let op = this.operation(token);
      if (!op.context || !op.confirmationMessageId || !sameContext(op.context, { ...context, messageId: op.context.messageId }) || context.messageId !== op.confirmationMessageId) throw new Error("Invalid confirmation identity");
      if (op.state === "cancelled") throw new Error("Confirmation cancelled");
      if (op.state === "done") return;
      if (op.action === "delete") this.options.runtime.assertAction?.(op.appId, op.action);
      if (op.state === "pending") {
        if (op.expires <= Date.now() || roleGeneration(this.role(context, op.appId)) !== op.generation) throw new Error("Stale confirmation");
        this.assertIdle(op.appId);
        const next = structuredClone(this.getJournal()); next.operations.find(item => item.token === token)!.state = "running"; await this.save(next); op = this.operation(token);
      }
      await this.finishOperation(token);
    });
  }
  async cancel(context: ManagementContext, token: string) {
    return this.chain.run(async () => {
      await this.authorize(context);
      const op = this.operation(token);
      if (!op.context || !op.confirmationMessageId || !sameContext(op.context, { ...context, messageId: op.context.messageId }) || context.messageId !== op.confirmationMessageId) throw new Error("Invalid confirmation identity");
      if (op.state === "cancelled") return;
      if (op.state !== "pending") throw new Error("Operation already started");
      const next = structuredClone(this.getJournal()); next.operations.find(item => item.token === token)!.state = "cancelled"; await this.save(next);
    });
  }
  async recover() {
    return this.chain.run(async () => {
      for (const op of this.getJournal().operations.filter(item => item.state === "running" || item.state === "cleaned")) {
        await this.finishOperation(op.token);
      }
    });
  }
  private async finishOperation(token: string) {
    const op = this.operation(token);
    await this.options.runtime.withQuiesced(op.appId, () => this.finishQuiesced(token));
  }
  private async finishQuiesced(token: string) {
      this.assertActive();
      let op = this.operation(token);
      if (op.state === "running") {
          const role = this.options.catalog.get().apps[op.appId];
          if (!role || ![op.generation, op.disabledGeneration].includes(roleGeneration(role))) throw new Error("Stale application");
          const tasks = await this.options.runtime.inFlightTasks(op.appId);
          this.assertActive();
          if (op.context) await this.authorize(op.context);
          const current = this.options.catalog.get().apps[op.appId];
          if (!current || ![op.generation, op.disabledGeneration].includes(roleGeneration(current))) throw new Error("Stale application");
          const authorizedTasks = op.inFlightTasks ?? (op.inFlight ? null : []);
          if (!authorizedTasks || tasks.some(id => !authorizedTasks.includes(id))) {
            const next = structuredClone(this.getJournal());
            next.operations.find(item => item.token === token)!.state = "cancelled";
            await this.save(next);
            throw new Error("In-flight work changed; new confirmation required");
          }
          await this.options.runtime.stopInFlight(op.appId, tasks);
          if (op.context) await this.authorize(op.context); else this.assertActive();
          await this.options.catalog.update(draft => {
            const role = draft.apps[op.appId];
            if (!role || ![op.generation, op.disabledGeneration].includes(roleGeneration(role))) throw new Error("Stale application");
            role.enabled = false;
            role.managementRevision = op.disabledRevision;
          });
          if (op.context) await this.authorize(op.context); else this.assertActive();
          await this.options.runtime.stop(op.appId);
          if (op.context) await this.authorize(op.context); else this.assertActive();
          if (op.action === "delete") {
            await this.options.runtime.retire(op.appId);
            if (op.context) await this.authorize(op.context); else this.assertActive();
            if (this.options.runtime.removeCredentials) await this.options.runtime.removeCredentials(op.appId);
            else await deleteAppSecret(appDataRoot(this.options.root, op.appId));
            if (op.context) await this.authorize(op.context); else this.assertActive();
          }
        if (op.action === "delete") {
          const next = structuredClone(this.getJournal()); next.operations.find(item => item.token === token)!.state = "cleaned"; await this.save(next);
          op = this.operation(token);
        }
      }
      if (op.action === "delete" && op.state === "cleaned") {
        if (op.context) await this.authorize(op.context); else this.assertActive();
        await this.options.catalog.update(draft => {
          const role = draft.apps[op.appId];
          if (role && roleGeneration(role) !== op.disabledGeneration) throw new Error("Stale application");
          if (role) delete draft.apps[op.appId];
        });
        if (op.context) await this.authorize(op.context); else this.assertActive();
        await this.options.runtime.forget(op.appId);
      }
      const next = structuredClone(this.getJournal()); next.operations.find(item => item.token === token)!.state = "done"; await this.save(next);
  }
  async enable(context: ManagementContext, appId: string, generation: string) {
    return this.chain.run(async () => {
      await this.authorize(context);
      this.assertIdle(appId);
      const role = this.role(context, appId);
      if (role.enabled && roleGeneration({ ...role, enabled: false }) === generation) return;
      if (role.enabled || roleGeneration(role) !== generation) throw new Error("Stale application");
      await this.options.runtime.withQuiesced(appId, async () => {
        await this.options.runtime.validateEnable(appId);
        await this.authorize(context);
        const mayStart = () => {
          const current = this.options.catalog.get().apps[appId];
          return this.accepting && this.options.runtime.isActive?.() !== false &&
            this.options.runtime.canEnable?.(appId, context) !== false &&
            !!current && roleGeneration(current) === generation;
        };
        const checkCurrent = () => {
          if (!mayStart()) throw new Error("Stale application");
        };
        checkCurrent();
        try {
          // Keep the disabled record until startup succeeds. Shutdown can then
          // fence the catalog without a late enable needing to write a rollback.
          await this.options.runtime.start(appId, mayStart);
          await this.authorize(context);
          await this.options.catalog.update(draft => {
            checkCurrent();
            draft.apps[appId].enabled = true;
          }, checkCurrent);
        } catch (error) {
          try { await this.options.runtime.stop(appId); }
          catch (stopError) { throw new AggregateError([error, stopError], "Enable failed and cleanup was incomplete"); }
          throw error;
        }
      });
    });
  }
  async rename(context: ManagementContext, appId: string, generation: string, name: string) {
    return this.chain.run(async () => {
      await this.authorize(context);
      this.assertIdle(appId);
      const value = name.trim();
      if (!value || value.length > 200) throw new Error("Invalid name");
      await this.options.catalog.update(draft => {
        const role = draft.apps[appId];
        if (!role || role.managedBy.appId !== context.managerAppId || role.managedBy.openId !== context.ownerOpenId || roleGeneration(role) !== generation) throw new Error("Stale application");
        role.name = value;
        role.managementRevision = revision();
      });
    });
  }
  async rebind(context: ManagementContext, appId: string, generation: string, target: Omit<NonNullable<Role["target"]>, "boundAt">) {
    return this.chain.run(async () => {
      await this.authorize(context);
      this.options.runtime.assertAction?.(appId, "rebind");
      this.assertIdle(appId);
      await this.options.runtime.withQuiesced(appId, async () => {
        const role = this.role(context, appId);
        if (roleGeneration(role) !== generation) throw new Error("Stale application");
        if (target.ownerOpenId !== context.ownerOpenId) throw new Error("Invalid target owner");
        if ((await this.options.runtime.inFlightTasks(appId)).length) throw new Error("Application has in-flight work");
        await this.authorize(context);
        if (roleGeneration(this.role(context, appId)) !== generation) throw new Error("Stale application");
        const previous = Date.parse(role.target?.boundAt ?? "");
        const boundAt = new Date(Math.max(Date.now(), Number.isFinite(previous) ? previous + 1 : 0)).toISOString();
        await this.options.ownership.assignRole(appId, RoleTargetSchema.parse({ ...target, boundAt }), role);
      });
    });
  }
  private async authorize(context: ManagementContext) {
    this.assertActive();
    if (!context.privateChat || !await this.options.runtime.authorize(context)) throw new Error("Unauthorized management request");
    this.assertActive();
  }
  /** P023: display names of the bots this owner manages or owns, for picking a free default name. */
  ownedNames(ownerOpenId: string): string[] {
    return Object.values(this.options.catalog.get().apps)
      .filter(role => role.managedBy.openId === ownerOpenId || role.target?.ownerOpenId === ownerOpenId)
      .map(role => role.name);
  }
  async listLocal() {
    this.assertActive();
    let catalog = this.options.catalog.get();
    if (Object.values(catalog.apps).some(role => !role.managementRevision)) {
      catalog = await this.options.catalog.update(draft => {
        for (const role of Object.values(draft.apps)) role.managementRevision ??= revision();
      });
    }
    const roles = Object.values(catalog.apps).sort((a, b) => a.appId.localeCompare(b.appId));
    if (roles.length > 500) throw new Error("Too many bots for status list");
    return Promise.all(roles.map(async role => {
      const status = await this.options.runtime.status(role.appId);
      const tasks = (await this.options.runtime.inFlightTasks(role.appId)).sort();
      return { appId: role.appId, name: role.name, status: status === "repair" ? status : role.enabled ? status : "disabled" as const,
        profile: await this.modelName(role), cwd: role.target?.cwd ?? "-", generation: roleGeneration(role),
        inFlightCount: tasks.length, inFlightGeneration: fingerprint(tasks) };
    }));
  }
  async disableLocal(appId: string, generation: string, inFlightGeneration: string) {
    return this.chain.run(async () => {
      this.assertActive();
      this.assertIdle(appId);
      await this.options.runtime.withQuiesced(appId, async () => {
        const role = this.options.catalog.get().apps[appId];
        if (!role || !role.enabled || roleGeneration(role) !== generation) throw new Error("Stale application");
        const tasks = (await this.options.runtime.inFlightTasks(appId)).sort();
        this.assertActive();
        const current = this.options.catalog.get().apps[appId];
        if (!current || !current.enabled || roleGeneration(current) !== generation) throw new Error("Stale application");
        if (fingerprint(tasks) !== inFlightGeneration) throw new Error("In-flight work changed; new confirmation required");
        const token = randomBytes(24).toString("hex"), disabledRevision = revision();
        const next = structuredClone(this.getJournal());
        if (next.operations.length >= journalLimit) {
          const now = Date.now();
          next.operations = next.operations.filter(op => op.state !== "pending" || op.expires > now);
          while (next.operations.length >= journalLimit) {
            const terminal = next.operations.findIndex(op => op.state === "done" || op.state === "cancelled");
            if (terminal < 0) throw new Error("Management confirmation capacity exhausted");
            next.operations.splice(terminal, 1);
          }
        }
        next.operations.push({ token, action: "disable", appId, generation, disabledRevision,
          disabledGeneration: roleGeneration({ ...role, enabled: false, managementRevision: disabledRevision }),
          local: true, expires: Date.now() + 15 * 60_000, inFlight: tasks.length > 0, inFlightTasks: tasks, state: "running" });
        await this.save(next);
        await this.finishQuiesced(token);
      });
    });
  }
  private page(context: ManagementContext, version: string, offset: number): string {
    const now = Date.now();
    for (const [key, value] of this.pages) if (value.expires <= now) this.pages.delete(key);
    while (this.pages.size >= 1000) this.pages.delete(this.pages.keys().next().value!);
    const key = randomBytes(24).toString("hex");
    this.pages.set(key, { context: { ...context }, version, offset, expires: now + 15 * 60_000 });
    return key;
  }
  /** P026-G2/G6: read-only snapshot of current managementRevision per owned appId. */
  revisions(context: Pick<ManagementContext, "managerAppId" | "ownerOpenId">): Record<string, string | undefined> {
    const out: Record<string, string | undefined> = Object.create(null);
    for (const role of Object.values(this.options.catalog.get().apps)) {
      if (role.managedBy.appId === context.managerAppId && role.managedBy.openId === context.ownerOpenId) {
        out[role.appId] = role.managementRevision;
      }
    }
    return out;
  }
  async list(
    context: ManagementContext,
    tokenOrOptions?: string | { offset?: number; listRevision?: string },
  ): Promise<{
    rows: ManagementRow[];
    previousToken?: string;
    nextToken?: string;
    totalPendingApprovals?: number;
    listRevision?: string;
    offset?: number;
  }> {
    await this.authorize(context);
    let catalog = this.options.catalog.get();
    if (Object.values(catalog.apps).some(role => role.managedBy.appId === context.managerAppId && role.managedBy.openId === context.ownerOpenId && !role.managementRevision)) {
      catalog = await this.options.catalog.update(draft => {
        for (const role of Object.values(draft.apps)) {
          if (role.managedBy.appId === context.managerAppId && role.managedBy.openId === context.ownerOpenId && !role.managementRevision) role.managementRevision = revision();
        }
      });
    }
    const version = fingerprint(catalog);
    let offset = 0;
    if (typeof tokenOrOptions === "string" && tokenOrOptions) {
      const page = this.pages.get(tokenOrOptions);
      if (!page || page.expires <= Date.now() || page.version !== version || !sameContext(page.context, context)) throw new Error("Invalid or stale page");
      offset = page.offset;
    } else if (tokenOrOptions && typeof tokenOrOptions === "object") {
      if (tokenOrOptions.listRevision !== undefined && tokenOrOptions.listRevision !== version) {
        throw new Error("Invalid or stale page");
      }
      if (typeof tokenOrOptions.offset === "number" && Number.isInteger(tokenOrOptions.offset) && tokenOrOptions.offset >= 0) {
        offset = tokenOrOptions.offset;
      }
    }
    const ownedRoles = Object.values(catalog.apps).filter(role => role.managedBy.appId === context.managerAppId && role.managedBy.openId === context.ownerOpenId);
    const enriched = await Promise.all(ownedRoles.map(async role => {
      const rawStatus = await this.options.runtime.status(role.appId);
      const effectiveStatus: ManagementStatus = rawStatus === "repair" ? rawStatus : role.enabled ? rawStatus : "disabled";
      const dash = role.enabled && this.options.runtime.dashboardStatus
        ? await this.options.runtime.dashboardStatus(role.appId)
        : { pendingApprovals: 0, inFlightTasks: 0, sessionClosed: false };
      const dashboardStatus = classifyBotDashboardStatus({
        enabled: role.enabled,
        connectionStatus: effectiveStatus,
        pendingApprovals: dash.pendingApprovals,
        inFlightTasks: dash.inFlightTasks,
        sessionClosed: dash.sessionClosed,
      });
      const pendingApprovals = dashboardStatus === "waiting" ? dash.pendingApprovals : 0;
      return {
        role,
        appId: role.appId,
        name: role.name,
        status: effectiveStatus,
        dashboardStatus,
        pendingApprovals,
        provider: dash.provider,
        modeId: dash.modeId,
        managementRevision: role.managementRevision,
        generation: roleGeneration(role),
      };
    }));
    const sorted = sortDashboardRows(enriched);
    const totalPendingApprovals = sorted.reduce((sum, item) => sum + item.pendingApprovals, 0);
    const maxOffset = sorted.length > 0 ? Math.floor((sorted.length - 1) / 5) * 5 : 0;
    const clampedOffset = Math.min(offset, maxOffset);
    const rows: ManagementRow[] = await Promise.all(sorted.slice(clampedOffset, clampedOffset + 5).map(async item => ({
      appId: item.appId,
      name: item.name,
      status: item.status,
      dashboardStatus: item.dashboardStatus,
      pendingApprovals: item.pendingApprovals,
      model: await this.modelName(item.role),
      cwd: item.role.target?.cwd ?? "-",
      generation: item.generation,
      ...(item.managementRevision ? { managementRevision: item.managementRevision } : {}),
      ...(item.provider ? { provider: item.provider } : {}),
      ...(item.modeId ? { modeId: item.modeId } : {}),
    })));
    await this.authorize(context);
    if (fingerprint(this.options.catalog.get()) !== version) throw new Error("Stale page");
    return {
      rows,
      totalPendingApprovals,
      listRevision: version,
      offset: clampedOffset,
      ...(clampedOffset > 0 ? { previousToken: this.page(context, version, Math.max(0, clampedOffset - 5)) } : {}),
      ...(clampedOffset + 5 < sorted.length ? { nextToken: this.page(context, version, clampedOffset + 5) } : {}),
    };
  }
}
