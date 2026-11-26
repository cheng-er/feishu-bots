import { createHash, randomBytes } from "node:crypto";
import type { BotCatalog } from "../../shared/bots.ts";
import type { BotCatalogStore, AgentOwnership } from "../store/bot-catalog.ts";
import type { ManagementRow, ManagementStatus } from "./management-cards.ts";

type Role = BotCatalog["apps"][string];
export type ManagementContext = { managerAppId: string; ownerOpenId: string; chatId: string; messageId: string; privateChat: boolean };
export interface ManagementRuntime {
  authorize(context: ManagementContext): Promise<boolean>;
  status(appId: string): Promise<ManagementStatus>;
  profileName(profileId?: string): Promise<string>;
  hasInFlight(appId: string): Promise<boolean>;
  validateEnable(appId: string): Promise<void>;
  start(appId: string): Promise<void>;
  stop(appId: string): Promise<void>;
  retire(appId: string): Promise<void>;
  withQuiesced<T>(appId: string, work: () => Promise<T>): Promise<T>;
}
type Options = { root: string; catalog: BotCatalogStore; ownership: AgentOwnership; runtime: ManagementRuntime };
const fingerprint = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const sameContext = (a: ManagementContext, b: ManagementContext) => a.managerAppId === b.managerAppId && a.ownerOpenId === b.ownerOpenId && a.chatId === b.chatId && a.messageId === b.messageId && a.privateChat === b.privateChat;
export const roleGeneration = (role: Role) => fingerprint(role);

export class ManagementService {
  private readonly options: Options;
  private readonly pages = new Map<string, { context: ManagementContext; version: string; offset: number; expires: number }>();
  constructor(options: Options) { this.options = options; }
  async load() {}
  private async authorize(context: ManagementContext) {
    if (!context.privateChat || !await this.options.runtime.authorize(context)) throw new Error("Unauthorized management request");
  }
  private page(context: ManagementContext, version: string, offset: number): string {
    const now = Date.now();
    for (const [key, value] of this.pages) if (value.expires <= now) this.pages.delete(key);
    while (this.pages.size >= 1000) this.pages.delete(this.pages.keys().next().value!);
    const key = randomBytes(24).toString("hex");
    this.pages.set(key, { context: { ...context }, version, offset, expires: now + 15 * 60_000 });
    return key;
  }
  async list(context: ManagementContext, token?: string): Promise<{ rows: ManagementRow[]; previousToken?: string; nextToken?: string }> {
    await this.authorize(context);
    const catalog = this.options.catalog.get();
    const version = fingerprint(catalog);
    let offset = 0;
    if (token) {
      const page = this.pages.get(token);
      if (!page || page.expires <= Date.now() || page.version !== version || !sameContext(page.context, context)) throw new Error("Invalid or stale page");
      offset = page.offset;
    }
    const roles = Object.values(catalog.apps).filter(role => role.managedBy.appId === context.managerAppId && role.managedBy.openId === context.ownerOpenId).sort((a, b) => a.appId.localeCompare(b.appId));
    const rows = await Promise.all(roles.slice(offset, offset + 5).map(async role => ({ appId: role.appId, name: role.name,
      status: role.enabled ? await this.options.runtime.status(role.appId) : "disabled" as const,
      profile: await this.options.runtime.profileName(role.target?.profileId), cwd: role.target?.cwd ?? "-", generation: roleGeneration(role) })));
    return { rows, ...(offset > 0 ? { previousToken: this.page(context, version, Math.max(0, offset - 5)) } : {}),
      ...(offset + 5 < roles.length ? { nextToken: this.page(context, version, offset + 5) } : {}) };
  }
}
