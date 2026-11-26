import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BotCatalogStore } from '../../server/store/bot-catalog.ts';
import { SecretStore } from '../../server/store/secret-store.ts';
import { appDataRoot } from '../../server/store/paths.ts';
import * as imports from '../../server/bots/import-app.ts';

async function fixture(t, extra = {}) {
  const root = await mkdtemp(join(tmpdir(), 'm5d-'));
  const catalog = new BotCatalogStore({ root }); await catalog.load();
  const stores = new Map();
  const secretFor = id => { if (!stores.has(id)) stores.set(id, new SecretStore(appDataRoot(root, id))); return stores.get(id); };
  const calls = [];
  const opts = { root, catalog, secretFor, legacyAppId: async () => 'cli_legacy', probe: async () => { calls.push('probe'); return 'Bot'; }, ...extra };
  assert.equal(typeof imports.ImportAppService, 'function', 'draft service must exist');
  const service = new imports.ImportAppService(opts); await service.load();
  t.after(async () => { await service.close(); for (const store of stores.values()) await store.close(); await catalog.close(); await rm(root, { recursive: true, force: true }); });
  return { root, catalog, secretFor, calls, service, opts };
}
const creds = { appId: 'cli_Import', appSecret: 'sample-secret' };
const input = { credentials: creds, name: 'Imported', description: '', managedBy: { appId: 'cli_Manager', openId: 'owner' } };

test('M5d-02 draft persists disabled and can be probed without WS', async t => {
  const { service, catalog, secretFor, calls } = await fixture(t);
  await service.createDraft(input);
  assert.equal(catalog.get().apps.cli_Import.enabled, false);
  assert.equal(catalog.get().apps.cli_Import.target, null);
  assert.deepEqual(await secretFor(creds.appId).read(), creds);
  assert.equal(await service.probeDraft(creds.appId), 'Bot');
  assert.deepEqual(calls, ['probe', 'probe']);
});

test('M5d-03 duplicate and invalid credentials never overwrite existing data', async t => {
  const { service, catalog, secretFor } = await fixture(t);
  await service.createDraft(input);
  await assert.rejects(service.createDraft({ ...input, credentials: { appId: 'cli_import', appSecret: 'other' } }), /Duplicate/);
  await assert.rejects(service.createDraft({ ...input, credentials: { appId: 'cli_LEGACY', appSecret: 'other' } }), /Duplicate/);
  await assert.rejects(service.createDraft({ ...input, credentials: { appId: 'invalid', appSecret: '' } }));
  assert.deepEqual(await secretFor(creds.appId).read(), creds);
  assert.equal(Object.keys(catalog.get().apps).length, 1);
});

test('M5d-04 concurrent case aliases publish at most one disabled draft', async t => {
  const { service, catalog } = await fixture(t);
  const result = await Promise.allSettled([service.createDraft(input), service.createDraft({ ...input, credentials: { appId: 'cli_import', appSecret: 'other' } })]);
  assert.equal(result.filter(x => x.status === 'fulfilled').length, 1);
  assert.equal(Object.keys(catalog.get().apps).length, 1);
});

