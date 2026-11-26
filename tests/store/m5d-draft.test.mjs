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
  const opts = { root, catalog, secretFor, withIdentityLock: async work => work(), legacyAppId: async () => 'cli_legacy', probe: async () => { calls.push('probe'); return 'Bot'; }, ...extra };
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


test('M5d-05 resumes when catalog published but journal update was interrupted', async t => {
  const { service, catalog, secretFor } = await fixture(t);
  const update = catalog.update.bind(catalog);
  let injected = true;
  catalog.update = async fn => { const result = await update(fn); if (injected) { injected = false; throw new Error('lost result'); } return result; };
  await assert.rejects(service.createDraft(input), /lost result/);
  assert.equal(catalog.get().apps.cli_Import.enabled, false);
  await service.createDraft(input);
  assert.deepEqual(await secretFor(creds.appId).read(), creds);
  assert.equal(await service.probeDraft(creds.appId), 'Bot');
});

test('M5d-06 rejects a pre-existing orphan secret and leaves it untouched', async t => {
  const { service, secretFor, catalog } = await fixture(t);
  await secretFor(creds.appId).write({ ...creds, appSecret: 'prior' });
  await assert.rejects(service.createDraft(input), /reconciliation/);
  assert.equal((await secretFor(creds.appId).read()).appSecret, 'prior');
  assert.equal(Object.keys(catalog.get().apps).length, 0);
});

test('M5d-07 withdrawal stops and confirms before deleting only imported local data', async t => {
  const { service, catalog, secretFor } = await fixture(t);
  await service.createDraft(input);
  const calls = [];
  assert.equal(typeof service.withdraw, 'function');
  await service.withdraw(creds.appId, { stopAndConfirm: async id => { calls.push(id); assert.ok(catalog.get().apps[id]); assert.ok(await secretFor(id).read()); } });
  assert.deepEqual(calls, [creds.appId]);
  assert.equal(catalog.get().apps[creds.appId], undefined);
  assert.equal(await secretFor(creds.appId).read(), null);
  await service.withdraw(creds.appId, { stopAndConfirm: async () => { throw new Error('must not repeat'); } });
});

test('M5d-08 withdrawal failure retains data and can resume', async t => {
  const { service, catalog, secretFor } = await fixture(t);
  await service.createDraft(input);
  assert.equal(typeof service.withdraw, 'function');
  await assert.rejects(service.withdraw(creds.appId, { stopAndConfirm: async () => { throw new Error('close unconfirmed'); } }), /close unconfirmed/);
  assert.ok(catalog.get().apps[creds.appId]);
  assert.ok(await secretFor(creds.appId).read());
  await service.withdraw(creds.appId, { stopAndConfirm: async () => {} });
  assert.equal(catalog.get().apps[creds.appId], undefined);
});


test('M5d-14 legacy identity lock spans preflight and publication', async t => {
  let held = false, entered = 0;
  const { service, catalog } = await fixture(t, {
    withIdentityLock: async work => { entered++; assert.equal(held, false); held = true; try { return await work(); } finally { held = false; } },
    legacyAppId: async () => { assert.equal(held, true); return null; },
    probe: async () => { assert.equal(held, true); return 'bot'; },
  });
  const update = catalog.update.bind(catalog);
  catalog.update = async fn => { assert.equal(held, true); return update(fn); };
  await service.createDraft(input);
  assert.equal(entered, 1);
});

test('M5d-16 closing drains accepted work and rejects later mutations', async t => {
  let release;
  let entered;
  const started = new Promise(resolve => { entered = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  const { service, catalog } = await fixture(t, { probe: async () => { entered(); await gate; return 'bot'; } });
  const creating = service.createDraft(input);
  await started;
  const closing = service.close();
  const late = assert.rejects(service.createDraft({ ...input, credentials: { appId: 'cli_late', appSecret: 'secret' } }), /closed|stopped/i);
  release();
  await creating; await closing;
  await late;
  assert.equal(catalog.get().apps.cli_late, undefined);
});

test('M5d-18 publication rechecks duplicate after probe when another writer wins', async t => {
  const { service, catalog } = await fixture(t);
  const update = catalog.update.bind(catalog);
  let injected = false;
  catalog.update = async fn => {
    if (!injected) {
      injected = true;
      await update(draft => { draft.apps.cli_import = { appId: 'cli_import', name: 'other', description: '', origin: 'register', managedBy: input.managedBy, enabled: false, target: null }; });
    }
    return update(fn);
  };
  await assert.rejects(service.createDraft(input), /Duplicate/);
  assert.equal(catalog.get().apps.cli_import.name, 'other');
  assert.equal(Object.keys(catalog.get().apps).length, 1);
});

test('M5d-19 withdrawal refuses case alias acquired by another record', async t => {
  const { service, catalog, secretFor } = await fixture(t);
  await service.createDraft(input);
  await assert.rejects(service.withdraw(creds.appId, { stopAndConfirm: async () => {
    await catalog.update(draft => {
      delete draft.apps.cli_Import;
      draft.apps.cli_import = { appId: 'cli_import', name: 'other', description: '', origin: 'register', managedBy: input.managedBy, enabled: false, target: null };
    });
  } }), /changed|duplicate/i);
  assert.equal(catalog.get().apps.cli_import.name, 'other');
  assert.deepEqual(await secretFor(creds.appId).read(), creds);
});
