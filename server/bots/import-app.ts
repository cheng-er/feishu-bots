import { AppIdSchema } from '../../shared/state.ts';
import { parseAppCredentials, type Credentials } from '../store/secret-store.ts';

/** Validate identity before probing; the caller must recheck duplicates atomically on publication. */
export async function preflightImport(credentials: Credentials, existingAppIds: readonly string[], probe: (credentials: Credentials) => Promise<string>): Promise<string> {
  credentials = parseAppCredentials(credentials);
  if (!AppIdSchema.safeParse(credentials.appId).success || !credentials.appSecret.trim()) throw new Error('Invalid app credentials');
  if (existingAppIds.some(id => id.toLowerCase() === credentials.appId.toLowerCase())) throw new Error('Duplicate application ID');
  return probe(credentials);
}

import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import { RoleBotSchema, RoleTargetSchema, type BotCatalog } from '../../shared/bots.ts';
import type { BotCatalogStore } from '../store/bot-catalog.ts';
import type { SecretStore } from '../store/secret-store.ts';
import { atomicWrite, readJsonStrict, StateWriteFence } from '../store/files.ts';
import { ensureDir } from '../store/paths.ts';
import { WriteChain } from '../store/chain.ts';

type Role = BotCatalog['apps'][string];
type DraftInput = { credentials: Credentials; name: string; description: string; managedBy: Role['managedBy'] };
const verificationSchema = z.object({ verificationId: z.string().min(1).max(256), expiresAt: z.iso.datetime({ offset: true }) }).strict();
const eventSchema = z.object({ eventId: z.string().min(1).max(256), observedAt: z.string().min(1).max(40) }).strict();
const journalSchema = z.object({ version: z.literal(1), entries: z.record(z.string(), z.object({ role: RoleBotSchema, phase: z.enum(['saving', 'draft', 'verifying', 'verified', 'binding', 'activating', 'active', 'rolling_back', 'rolled_back', 'withdrawing', 'withdrawn']), ownerOpenId: z.string().min(1).max(128).optional(), verification: verificationSchema.optional(), target: RoleTargetSchema.optional(), unconfirmed: z.array(eventSchema).default([]) }).strict()) }).strict().superRefine((journal, ctx) => {
  for (const [id, entry] of Object.entries(journal.entries)) {
    if (id !== entry.role.appId || entry.role.origin !== 'import' || !entry.role.managementRevision) ctx.addIssue({ code: 'custom', message: 'Invalid import journal identity' });
    if (['verified', 'binding', 'activating', 'active'].includes(entry.phase) && !entry.ownerOpenId) ctx.addIssue({ code: 'custom', message: 'Missing verified owner' });
    if (['binding', 'activating', 'active'].includes(entry.phase) && (!entry.target || entry.target.ownerOpenId !== entry.ownerOpenId)) ctx.addIssue({ code: 'custom', message: 'Missing or mismatched target' });
    if (['saving', 'draft', 'verifying', 'verified', 'binding'].includes(entry.phase) && (entry.role.enabled || entry.role.target)) ctx.addIssue({ code: 'custom', message: 'Invalid draft state' });
    if (['activating', 'active'].includes(entry.phase) && (JSON.stringify(entry.role.target) !== JSON.stringify(entry.target) || entry.role.enabled !== (entry.phase === 'active'))) ctx.addIssue({ code: 'custom', message: 'Invalid activation state' });
    if (['rolling_back', 'rolled_back', 'withdrawing', 'withdrawn'].includes(entry.phase) && entry.role.enabled) ctx.addIssue({ code: 'custom', message: 'Invalid stopped state' });
  }
});
type Journal = z.infer<typeof journalSchema>;
export interface ImportAppOptions {
  root: string;
  catalog: BotCatalogStore;
  /** The coordinator supplies the sole leased SecretStore for each application. */
  secretFor(appId: string): Pick<SecretStore, 'read' | 'write' | 'delete'>;
  /** Shared with every application identity and secret writer; caller holds the coordinator root lease. */
  withIdentityLock<T>(work: () => Promise<T>): Promise<T>;
  legacyAppId(): Promise<string | null>;
  probe(credentials: Credentials): Promise<string>;
  now?: () => number;
}

/** Adapters must be idempotent for one operation ID. Connection methods must
 * serialize with the coordinator and retain the application lease until close. */
export interface ImportHandoffRuntime {
  confirmExternalStopped(appId: string): Promise<void>;
  // Snapshot old-listener/cutover pending events after the old connection is closed.
  collectForwardUnconfirmed(appId: string): Promise<Array<{ eventId: string; observedAt: string }>>;
  startVerification(appId: string): Promise<void>;
  activate(appId: string): Promise<void>;
  stopAndConfirm(appId: string): Promise<void>;
  collectUnconfirmed(appId: string): Promise<Array<{ eventId: string; observedAt: string }>>;
  restoreExternal(appId: string): Promise<void>;
}
export interface ImportVerifier {
  // Validates app, private sender, challenge and expiry; durably consumes the
  // challenge and records verifiedFeishuIdentity in this app before returning.
  // Every call authenticates the event, including replay and expiry; the stable
  // verificationId is a non-secret event identifier, never the challenge code.
  // On retry, reject a mismatch against expected before consuming a challenge.
  // Retry for the same operation and event returns the same identity and expiry.
  consume(input: { operationId: string; appId: string; event: Record<string, unknown>; expected?: z.infer<typeof verificationSchema> }): Promise<{ appId: string; ownerOpenId: string; verificationId: string; expiresAt: string } | null>;
}
export interface ImportAgent {
  // Must reconcile a lost response by operation ID before creating an agent.
  ensure(input: { operationId: string; appId: string; ownerOpenId: string }): Promise<z.infer<typeof RoleTargetSchema>>;
}
export interface ImportOwnership {
  assignRole(appId: string, target: Role['target'], expected: Role): Promise<BotCatalog>;
}
const active = new WeakMap<BotCatalogStore, ImportAppService>();
export class ImportAppService {
  private readonly chain = new WriteChain();
  private readonly fence: StateWriteFence;
  private readonly path: string;
  private journal?: Journal;
  private closing?: Promise<void>;
  private readonly options: ImportAppOptions;
  constructor(options: ImportAppOptions) {
    this.options = options;
    this.path = join(options.root, 'imports.v1.json');
    this.fence = new StateWriteFence(this.path);
  }
  async load() {
    if (this.closing || this.journal || active.has(this.options.catalog)) throw new Error('Import service already active');
    active.set(this.options.catalog, this);
    try {
      await this.fence.beforeLoad();
      this.journal = await readJsonStrict(this.path, journalSchema) ?? { version: 1, entries: {} };
    } catch (error) { active.delete(this.options.catalog); throw error; }
  }
  close(): Promise<void> {
    return this.closing ??= (async () => {
      await this.chain.drain();
      await this.fence.close();
      this.journal = undefined;
      if (active.get(this.options.catalog) === this) active.delete(this.options.catalog);
    })();
  }
  private run<T>(work: () => Promise<T>): Promise<T> {
    if (this.closing) return Promise.reject(new Error('Import service closed'));
    return this.chain.run(work);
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
    return this.run(() => this.options.withIdentityLock(async () => {
      const credentials = parseAppCredentials(input.credentials);
      const journal = this.current();
      const previous = journal.entries[credentials.appId];
      const role = RoleBotSchema.parse({ appId: credentials.appId, name: input.name, description: input.description, managedBy: input.managedBy, origin: 'import', enabled: false, target: null, managementRevision: previous?.role.managementRevision ?? randomBytes(24).toString('hex') });
      const published = this.options.catalog.get().apps[credentials.appId];
      const alreadyPublished = !!previous && JSON.stringify(published) === JSON.stringify(role);
      const legacy = await this.options.legacyAppId();
      const ids = [...Object.keys(this.options.catalog.get().apps).filter(id => !alreadyPublished || id !== credentials.appId), ...Object.keys(journal.entries).filter(id => id !== credentials.appId), ...(legacy ? [legacy] : [])];
      if (previous && (previous.phase !== 'saving' || JSON.stringify(previous.role) !== JSON.stringify(role))) throw new Error('Duplicate application ID');
      await preflightImport(credentials, ids, this.options.probe);
      const secrets = this.options.secretFor(credentials.appId);
      const stored = await secrets.read();
      if (stored && (!previous || stored.appId !== credentials.appId || stored.appSecret !== credentials.appSecret)) throw new Error('Existing credentials require reconciliation');
      if (!previous) {
        journal.entries[credentials.appId] = { role, phase: 'saving', unconfirmed: [] };
        await this.save(journal);
      }
      if (!stored) await secrets.write(credentials);
      if (!alreadyPublished) await this.options.catalog.update(draft => {
        if (Object.keys(draft.apps).some(id => id.toLowerCase() === credentials.appId.toLowerCase())) throw new Error('Duplicate application ID');
        draft.apps[credentials.appId] = role;
      });
      const next = this.current();
      next.entries[credentials.appId].phase = 'draft';
      await this.save(next);
    }));
  }
  beginHandoff(appId: string, runtime: Pick<ImportHandoffRuntime, 'confirmExternalStopped' | 'collectForwardUnconfirmed' | 'startVerification'>): Promise<void> {
    return this.run(async () => {
      const journal = this.current();
      const entry = journal.entries[appId];
      if (!entry || !['draft', 'verifying'].includes(entry.phase)) throw new Error('Import is not a draft');
      if (JSON.stringify(this.options.catalog.get().apps[appId]) !== JSON.stringify(entry.role) || entry.role.enabled) throw new Error('Import changed');
      await runtime.confirmExternalStopped(appId);
      const observed = z.array(eventSchema).parse(await runtime.collectForwardUnconfirmed(appId));
      this.mergeUnconfirmed(entry, observed);
      entry.phase = 'verifying';
      await this.save(journal);
      await runtime.startVerification(appId);
    });
  }

  completeHandoff(appId: string, event: Record<string, unknown>, deps: { runtime: Pick<ImportHandoffRuntime, 'activate'>; verifier: ImportVerifier; agent: ImportAgent; ownership: ImportOwnership }): Promise<void> {
    return this.run(async () => {
      let journal = this.current();
      let entry = journal.entries[appId];
      if (!entry || !['verifying', 'verified', 'binding', 'activating', 'active'].includes(entry.phase)) throw new Error('Import is not verifying');
      if (event.appId !== appId) throw new Error('Wrong application');
      const operationId = entry.role.managementRevision;
      if (!operationId) throw new Error('Import requires reconciliation');
      if (entry.phase !== 'verifying' && !entry.verification) throw new Error('Verification requires reconciliation');
      const verified = await deps.verifier.consume({ operationId, appId, event, expected: entry.verification });
      if (!verified || verified.appId !== appId || !verified.ownerOpenId) throw new Error('Owner verification failed');
      const proof = verificationSchema.parse({ verificationId: verified.verificationId, expiresAt: verified.expiresAt });
      const deadline = Date.parse(proof.expiresAt);
      const assertUnexpired = () => {
        if (!Number.isFinite(deadline) || deadline <= (this.options.now?.() ?? Date.now())) throw new Error('Owner verification expired');
      };
      assertUnexpired();
      if (entry.phase === 'verifying') {
        entry.ownerOpenId = verified.ownerOpenId;
        entry.verification = proof;
        entry.phase = 'verified';
        await this.save(journal);
      } else if (!entry.verification || entry.ownerOpenId !== verified.ownerOpenId || entry.verification.verificationId !== proof.verificationId || entry.verification.expiresAt !== proof.expiresAt) {
        throw new Error('Verification does not match original operation');
      }
      if (entry.phase === 'verified') {
        const target = RoleTargetSchema.parse(await deps.agent.ensure({ operationId, appId, ownerOpenId: entry.ownerOpenId! }));
        if (target.ownerOpenId !== entry.ownerOpenId) throw new Error('Agent owner mismatch');
        entry.target = target;
        entry.phase = 'binding';
        await this.save(journal);
      }
      if (entry.phase === 'binding') {
        assertUnexpired();
        const expected = entry.role;
        const desired = { ...expected, target: entry.target! };
        const current = this.options.catalog.get().apps[appId];
        if (JSON.stringify(current) === JSON.stringify(expected)) await deps.ownership.assignRole(appId, entry.target!, expected);
        else if (JSON.stringify(current) !== JSON.stringify(desired)) throw new Error('Import changed; reconcile binding');
        if (JSON.stringify(this.options.catalog.get().apps[appId]) !== JSON.stringify(desired)) throw new Error('Binding not confirmed');
        entry.role = desired;
        entry.phase = 'activating';
        await this.save(journal);
      }
      if (entry.phase === 'activating') {
        assertUnexpired();
        const expected = entry.role;
        const enabled = { ...expected, enabled: true };
        await this.options.catalog.update(draft => {
          const current = draft.apps[appId];
          if (JSON.stringify(current) === JSON.stringify(expected)) draft.apps[appId] = enabled;
          else if (JSON.stringify(current) !== JSON.stringify(enabled)) throw new Error('Import changed; reconcile activation');
        });
        assertUnexpired();
        await deps.runtime.activate(appId);
        journal = this.current(); entry = journal.entries[appId];
        entry.role = enabled;
        entry.phase = 'active';
        await this.save(journal);
      }
    });
  }

  /** Coordinator must consult this before startup, management enable, or routing.
   * A verification-only restart must call beginHandoff to confirm the old listener again. */
  connectionPolicy(appId: string): 'blocked' | 'verification-only' | 'active' {
    const entry = this.current().entries[appId];
    if (!entry) return 'blocked';
    if (entry.phase === 'verifying') return 'verification-only';
    if (entry.phase === 'active' && entry.verification) {
      const current = this.options.catalog.get().apps[appId];
      if (JSON.stringify(current) === JSON.stringify(entry.role)) return 'active';
    }
    return 'blocked';
  }

  private mergeUnconfirmed(entry: Journal['entries'][string], observed: Array<{ eventId: string; observedAt: string }>) {
    for (const item of observed) {
      const existing = entry.unconfirmed.find(event => event.eventId === item.eventId);
      if (existing && existing.observedAt !== item.observedAt) throw new Error('Conflicting event evidence');
      if (!existing) entry.unconfirmed.push(item);
    }
  }

  /** Add events discovered after the initial old-listener snapshot. */
  recordUnconfirmed(appId: string, events: Array<{ eventId: string; observedAt: string }>): Promise<void> {
    return this.run(async () => {
      const journal = this.current();
      const entry = journal.entries[appId];
      if (!entry || !['verifying', 'verified', 'binding', 'activating', 'active', 'rolling_back', 'rolled_back'].includes(entry.phase)) throw new Error('Import is not in handoff');
      this.mergeUnconfirmed(entry, z.array(eventSchema).parse(events));
      await this.save(journal);
    });
  }

  unconfirmed(appId: string): Array<{ eventId: string; observedAt: string }> {
    const entry = this.current().entries[appId];
    if (!entry) throw new Error('Unknown import');
    return entry.unconfirmed;
  }

  rollback(appId: string, runtime: Pick<ImportHandoffRuntime, 'stopAndConfirm' | 'collectUnconfirmed' | 'restoreExternal'>): Promise<void> {
    return this.run(async () => {
      let journal = this.current();
      let entry = journal.entries[appId];
      if (!entry || !['verifying', 'verified', 'binding', 'activating', 'active', 'rolling_back', 'rolled_back'].includes(entry.phase)) throw new Error('Import is not in handoff');
      if (entry.phase === 'rolled_back') return;
      const role = this.options.catalog.get().apps[appId];
      const expected = entry.role;
      const candidates = [expected, { ...expected, enabled: true }, ...(entry.target ? [{ ...expected, target: entry.target }, { ...expected, target: entry.target, enabled: true }] : [])];
      if (!role || !candidates.some(candidate => JSON.stringify(candidate) === JSON.stringify(role))) throw new Error('Import changed; reconcile rollback');
      entry.role = { ...role, enabled: false };
      entry.phase = 'rolling_back';
      await this.save(journal);
      const disabled = entry.role;
      await this.options.catalog.update(draft => {
        const current = draft.apps[appId];
        if (JSON.stringify(current) !== JSON.stringify(role) && JSON.stringify(current) !== JSON.stringify(disabled)) throw new Error('Import changed; reconcile rollback');
        draft.apps[appId] = disabled;
      });
      await runtime.stopAndConfirm(appId);
      const observed = z.array(eventSchema).parse(await runtime.collectUnconfirmed(appId));
      journal = this.current(); entry = journal.entries[appId];
      this.mergeUnconfirmed(entry, observed);
      await this.save(journal);
      await runtime.restoreExternal(appId);
      journal = this.current(); journal.entries[appId].phase = 'rolled_back';
      await this.save(journal);
    });
  }

  withdraw(appId: string, runtime: { stopAndConfirm(appId: string): Promise<void> }): Promise<void> {
    return this.run(() => this.options.withIdentityLock(async () => {
      let journal = this.current();
      const entry = journal.entries[appId];
      if (!entry) throw new Error('Unknown import');
      if (entry.phase === 'withdrawn') return;
      if (!['draft', 'rolled_back', 'withdrawing'].includes(entry.phase)) throw new Error('Rollback required before withdrawal');
      const current = this.options.catalog.get().apps[appId];
      if (current && JSON.stringify(current) !== JSON.stringify(entry.role)) throw new Error('Import changed; reconcile before withdrawal');
      if (entry.phase !== 'withdrawing') {
        entry.phase = 'withdrawing';
        await this.save(journal);
      }
      // Reconfirm on every retry, including after a crash or a lost response.
      await runtime.stopAndConfirm(appId);
      await this.options.catalog.update(draft => {
        const role = draft.apps[appId];
        if (Object.keys(draft.apps).some(id => id !== appId && id.toLowerCase() === appId.toLowerCase()) || (role && JSON.stringify(role) !== JSON.stringify(entry.role))) throw new Error('Import changed; reconcile before withdrawal');
        delete draft.apps[appId];
      });
      await this.options.secretFor(appId).delete();
      journal = this.current();
      journal.entries[appId].phase = 'withdrawn';
      await this.save(journal);
    }));
  }
  probeDraft(appId: string): Promise<string> {
    return this.run(async () => {
      const entry = this.current().entries[appId];
      const role = this.options.catalog.get().apps[appId];
      if (!entry || entry.phase !== 'draft' || !role || role.enabled) throw new Error('Unknown disabled draft');
      const credentials = await this.options.secretFor(appId).read();
      if (!credentials || credentials.appId !== appId) throw new Error('Credentials require reconciliation');
      return this.options.probe(credentials);
    });
  }
}
