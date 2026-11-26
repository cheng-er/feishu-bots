import { AppIdSchema } from '../../shared/state.ts';
import type { Credentials } from '../store/secret-store.ts';

/** Validate identity before probing; the caller must recheck duplicates atomically on publication. */
export async function preflightImport(credentials: Credentials, existingAppIds: readonly string[], probe: (credentials: Credentials) => Promise<string>): Promise<string> {
  if (!AppIdSchema.safeParse(credentials.appId).success || !credentials.appSecret.trim()) throw new Error('Invalid app credentials');
  if (existingAppIds.some(id => id.toLowerCase() === credentials.appId.toLowerCase())) throw new Error('Duplicate application ID');
  return probe(credentials);
}

import { join } from 'node:path';
import { z } from 'zod';
import { RoleBotSchema, type BotCatalog } from '../../shared/bots.ts';
import type { BotCatalogStore } from '../store/bot-catalog.ts';
import type { SecretStore } from '../store/secret-store.ts';
import { atomicWrite, readJsonStrict, StateWriteFence } from '../store/files.ts';
import { ensureDir } from '../store/paths.ts';
import { WriteChain } from '../store/chain.ts';

type Role = BotCatalog['apps'][string];
type DraftInput = { credentials: Credentials; name: string; description: string; managedBy: Role['managedBy'] };
const journalSchema = z.object({ version: z.literal(1), entries: z.record(z.string(), z.object({ role: RoleBotSchema, phase: z.enum(['saving', 'draft']) }).strict()) }).strict().superRefine((journal, ctx) => {
  for (const [id, entry] of Object.entries(journal.entries)) {
    if (id !== entry.role.appId || entry.role.origin !== 'import') ctx.addIssue({ code: 'custom', message: 'Invalid import journal identity' });
  }
});
type Journal = z.infer<typeof journalSchema>;
export interface ImportAppOptions {
  root: string;
  catalog: BotCatalogStore;
  secretFor(appId: string): Pick<SecretStore, 'read' | 'write' | 'delete'>;
  /** Must be read while the coordinator holds exclusive control of compatibility identity. */
  legacyAppId(): Promise<string | null>;
  probe(credentials: Credentials): Promise<string>;
}
const active = new WeakMap<BotCatalogStore, ImportAppService>();
export class ImportAppService {
  private readonly chain = new WriteChain();
  private readonly fence: StateWriteFence;
  private readonly path: string;
  private journal?: Journal;
  private readonly options: ImportAppOptions;
  constructor(options: ImportAppOptions) {
    this.options = options;
    this.path = join(options.root, 'imports.v1.json');
    this.fence = new StateWriteFence(this.path);
  }
  async load() {
    if (this.journal || active.has(this.options.catalog)) throw new Error('Import service already active');
    active.set(this.options.catalog, this);
    try {
      await this.fence.beforeLoad();
      this.journal = await readJsonStrict(this.path, journalSchema) ?? { version: 1, entries: {} };
    } catch (error) { active.delete(this.options.catalog); throw error; }
  }
  async close() {
    await this.chain.drain();
    await this.fence.close();
    this.journal = undefined;
    if (active.get(this.options.catalog) === this) active.delete(this.options.catalog);
  }
  private current(): Journal {
    if (!this.journal) throw new Error('Import service not loaded');
    return structuredClone(this.journal);
  }
  private async save(journal: Journal) {
    const next = journalSchema.parse(journal);
    await ensureDir(this.options.root);
    await atomicWrite(this.path, JSON.stringify(next), this.fence);
    this.journal = next;
  }
  createDraft(input: DraftInput): Promise<void> {
    return this.chain.run(async () => {
      const { credentials } = input;
      const journal = this.current();
      const previous = journal.entries[credentials.appId];
      const role = RoleBotSchema.parse({ appId: credentials.appId, name: input.name, description: input.description, managedBy: input.managedBy, origin: 'import', enabled: false, target: null });
      const legacy = await this.options.legacyAppId();
      const ids = [...Object.keys(this.options.catalog.get().apps), ...Object.keys(journal.entries).filter(id => id !== credentials.appId), ...(legacy ? [legacy] : [])];
      if (previous && (previous.phase !== 'saving' || JSON.stringify(previous.role) !== JSON.stringify(role))) throw new Error('Duplicate application ID');
      await preflightImport(credentials, ids, this.options.probe);
      const secrets = this.options.secretFor(credentials.appId);
      const stored = await secrets.read();
      if (stored && (!previous || stored.appId !== credentials.appId || stored.appSecret !== credentials.appSecret)) throw new Error('Existing credentials require reconciliation');
      if (!previous) {
        journal.entries[credentials.appId] = { role, phase: 'saving' };
        await this.save(journal);
      }
      if (!stored) await secrets.write(credentials);
      await this.options.catalog.update(draft => {
        if (Object.keys(draft.apps).some(id => id.toLowerCase() === credentials.appId.toLowerCase())) throw new Error('Duplicate application ID');
        draft.apps[credentials.appId] = role;
      });
      const next = this.current();
      next.entries[credentials.appId].phase = 'draft';
      await this.save(next);
    });
  }
  probeDraft(appId: string): Promise<string> {
    return this.chain.run(async () => {
      const entry = this.current().entries[appId];
      const role = this.options.catalog.get().apps[appId];
      if (!entry || entry.phase !== 'draft' || !role || role.enabled) throw new Error('Unknown disabled draft');
      const credentials = await this.options.secretFor(appId).read();
      if (!credentials || credentials.appId !== appId) throw new Error('Credentials require reconciliation');
      return this.options.probe(credentials);
    });
  }
}

