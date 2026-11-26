import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BotCatalogStore } from '../../server/store/bot-catalog.ts';
import { SecretStore } from '../../server/store/secret-store.ts';
import { appDataRoot } from '../../server/store/paths.ts';
import { ImportAppService } from '../../server/bots/import-app.ts';

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'm5d-handoff-'));
  const catalog = new BotCatalogStore({ root }); await catalog.load();
  const stores = new Map();
  const secretFor = id => { if (!stores.has(id)) stores.set(id, new SecretStore(appDataRoot(root, id))); return stores.get(id); };
  const service = new ImportAppService({ root, catalog, secretFor, withIdentityLock: async work => work(), legacyAppId: async () => null, probe: async () => 'bot' });
  await service.load();
  t.after(async () => { await service.close(); for (const store of stores.values()) await store.close(); await catalog.close(); await rm(root, { recursive: true, force: true }); });
  const appId = 'cli_Handoff';
  await service.createDraft({ credentials: { appId, appSecret: 'secret' }, name: 'bot', description: '', managedBy: { appId: 'cli_Manager', openId: 'manager' } });
  const calls = [];
  const runtime = {
    confirmExternalStopped: async id => { assert.equal(id, appId); calls.push('external-stopped'); },
    collectForwardUnconfirmed: async () => [],
    startVerification: async id => { assert.equal(id, appId); calls.push('verify-only'); },
    stopAndConfirm: async id => { assert.equal(id, appId); calls.push('plugin-stopped'); },
    collectUnconfirmed: async () => { calls.push('collect'); return [{ eventId: 'event-1', observedAt: '2026-11-26T00:00:00Z' }]; },
    restoreExternal: async () => { calls.push('external-restored'); },
    activate: async () => { calls.push('active'); },
  };
  const verifier = { verify: async ({ event }) => event.valid && event.private === true && !event.wrongUnion ? { appId, ownerOpenId: 'new-app-owner', verificationId: 'original-event', managerVerifiedAt: '2026-11-26T00:00:00.000Z', assertCurrent() {} } : null };
  const agent = { ensure: async ({ ownerOpenId }) => ({ agentId: 'agent-1', cwd: '/agent', ownerOpenId, boundAt: '2026-11-26T00:00:00Z' }) };
  const ownership = { assignRole: async (id, target, expected) => catalog.update(draft => { assert.deepEqual(draft.apps[id], expected); draft.apps[id].target = target; }) };
  return { service, catalog, appId, calls, runtime, verifier, agent, ownership, root, secretFor };
}

test('M5d-09 handoff refuses unknown old connection and starts verification only after confirmed stop', async t => {
  const { service, appId, calls, runtime, catalog } = await fixture(t);
  assert.equal(typeof service.beginHandoff, 'function');
  await assert.rejects(service.beginHandoff(appId, { ...runtime, confirmExternalStopped: async () => { throw new Error('old connection unknown'); } }), /old connection unknown/);
  assert.deepEqual(calls, []);
  assert.equal(catalog.get().apps[appId].enabled, false);
  await service.beginHandoff(appId, runtime);
  assert.deepEqual(calls, ['external-stopped', 'verify-only']);
  assert.equal(catalog.get().apps[appId].enabled, false);
});

test('M5d-10 wrong app, union and non-private events cannot bind; verified owner binds fixed agent', async t => {
  const { service, appId, calls, runtime, verifier, agent, ownership, catalog } = await fixture(t);
  await service.beginHandoff(appId, runtime);
  const dependencies = { runtime, verifier, agent, ownership };
  await assert.rejects(service.completeHandoff(appId, { appId: 'cli_wrong', valid: true, private: true }, dependencies));
  await assert.rejects(service.completeHandoff(appId, { appId, valid: true, wrongUnion: true, private: true }, dependencies));
  await assert.rejects(service.completeHandoff(appId, { appId, valid: true, private: false }, dependencies));
  assert.equal(catalog.get().apps[appId].target, null);
  assert.ok(!calls.includes('active'));
  await service.completeHandoff(appId, { appId, valid: true, private: true }, dependencies);
  assert.equal(catalog.get().apps[appId].target.ownerOpenId, 'new-app-owner');
  assert.equal(catalog.get().apps[appId].target.agentId, 'agent-1');
  assert.equal(catalog.get().apps[appId].enabled, true);
  await service.completeHandoff(appId, { appId, valid: true, private: true }, dependencies);
  assert.equal(calls.filter(x => x === 'active').length, 1);
});

test('M5d-11 rollback preserves unconfirmed events before restoring original listener', async t => {
  const { service, appId, calls, runtime } = await fixture(t);
  await service.beginHandoff(appId, runtime);
  await assert.rejects(service.rollback(appId, { ...runtime, stopAndConfirm: async () => { throw new Error('not closed'); } }), /not closed/);
  assert.ok(!calls.includes('external-restored'));
  await service.rollback(appId, runtime);
  assert.deepEqual(calls.slice(-3), ['plugin-stopped', 'collect', 'external-restored']);
  assert.deepEqual(service.unconfirmed(appId), [{ eventId: 'event-1', observedAt: '2026-11-26T00:00:00Z' }]);
});

test('M5d-12 failed activation retries without recreating target and rollback retains evidence across retry', async t => {
  const { service, appId, calls, runtime, verifier, agent, ownership, catalog } = await fixture(t);
  await service.beginHandoff(appId, runtime);
  let agentCalls = 0;
  let activateCalls = 0;
  const wrappedAgent = { ensure: async arg => { agentCalls++; return agent.ensure(arg); } };
  const flaky = { ...runtime, activate: async () => { activateCalls++; if (activateCalls === 1) throw new Error('activation uncertain'); } };
  const deps = { runtime: flaky, verifier, agent: wrappedAgent, ownership };
  await assert.rejects(service.completeHandoff(appId, { appId, valid: true, private: true }, deps), /activation uncertain/);
  assert.equal(catalog.get().apps[appId].target.agentId, 'agent-1');
  await service.completeHandoff(appId, { appId, valid: true, private: true }, deps);
  assert.equal(agentCalls, 1);
  assert.equal(activateCalls, 2);
  let restoreCalls = 0;
  const flakyRollback = { ...runtime, restoreExternal: async () => { restoreCalls++; if (restoreCalls === 1) throw new Error('restore uncertain'); } };
  await assert.rejects(service.rollback(appId, flakyRollback), /restore uncertain/);
  assert.equal(catalog.get().apps[appId].enabled, false);
  assert.deepEqual(service.unconfirmed(appId), [{ eventId: 'event-1', observedAt: '2026-11-26T00:00:00Z' }]);
  await service.rollback(appId, flakyRollback);
  assert.equal(restoreCalls, 2);
  assert.equal(service.unconfirmed(appId).length, 1);
});

test('M5d-13 corrupted journal cannot claim verified phase without owner', async t => {
  const { service, appId, root } = await fixture(t);
  assert.equal(typeof service.beginHandoff, 'function');
  // Exposed only through reloading a tampered file, never through service API.
  await service.close();
  const { readFile, writeFile } = await import('node:fs/promises');
  const path = join(root, 'imports.v1.json');
  const journal = JSON.parse(await readFile(path, 'utf8'));
  journal.entries[appId].phase = 'verified';
  await writeFile(path, JSON.stringify(journal));
  const anotherCatalog = new BotCatalogStore({ root }); await anotherCatalog.load();
  const other = new ImportAppService({ root, catalog: anotherCatalog, secretFor: () => { throw new Error('not used'); }, withIdentityLock: async work => work(), legacyAppId: async () => null, probe: async () => 'bot' });
  await assert.rejects(other.load());
  await anotherCatalog.close();
});

test('M5d-15 connection policy fails closed during draft, verification, uncertain activation and rollback', async t => {
  const { service, appId, runtime, verifier, agent, ownership } = await fixture(t);
  assert.equal(typeof service.connectionPolicy, 'function');
  assert.equal(service.connectionPolicy(appId), 'blocked');
  await service.beginHandoff(appId, runtime);
  assert.equal(service.connectionPolicy(appId), 'verification-only');
  const deps = { runtime: { ...runtime, activate: async () => { throw new Error('uncertain'); } }, verifier, agent, ownership };
  await assert.rejects(service.completeHandoff(appId, { appId, valid: true, private: true }, deps), /uncertain/);
  assert.equal(service.connectionPolicy(appId), 'blocked');
  await service.completeHandoff(appId, { appId, valid: true, private: true }, { ...deps, runtime });
  assert.equal(service.connectionPolicy(appId), 'active');
  await assert.rejects(service.rollback(appId, { ...runtime, stopAndConfirm: async () => { throw new Error('uncertain'); } }), /uncertain/);
  assert.equal(service.connectionPolicy(appId), 'blocked');
  await service.rollback(appId, runtime);
  assert.equal(service.connectionPolicy(appId), 'blocked');
});

test('M5d-17 rollback ledger and blocked state survive reopening', async t => {
  const { service, catalog, appId, runtime, root, secretFor } = await fixture(t);
  await service.beginHandoff(appId, runtime);
  await service.rollback(appId, runtime);
  await service.close();
  const reopened = new ImportAppService({ root, catalog, secretFor, withIdentityLock: async work => work(), legacyAppId: async () => null, probe: async () => 'bot' });
  await reopened.load();
  try {
    assert.deepEqual(reopened.unconfirmed(appId), [{ eventId: 'event-1', observedAt: '2026-11-26T00:00:00Z' }]);
    assert.equal(reopened.connectionPolicy(appId), 'blocked');
  } finally { await reopened.close(); }
});
