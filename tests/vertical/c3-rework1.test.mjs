import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BotCatalogStore } from '../../server/store/bot-catalog.ts';
import { SecretStore } from '../../server/store/secret-store.ts';
import { appDataRoot } from '../../server/store/paths.ts';
import { ImportAppService } from '../../server/bots/import-app.ts';

async function fixture(t, overrides = {}) {
  const root = await mkdtemp(join(tmpdir(), 'm5d-rework-'));
  const catalog = new BotCatalogStore({ root }); await catalog.load();
  const stores = new Map();
  const secretFor = id => { if (!stores.has(id)) stores.set(id, new SecretStore(appDataRoot(root, id))); return stores.get(id); };
  const service = new ImportAppService({ root, catalog, secretFor, withIdentityLock: async work => work(), legacyAppId: async () => null, probe: async () => 'bot', ...overrides });
  await service.load();
  t.after(async () => { await service.close(); for (const s of stores.values()) await s.close(); await catalog.close(); await rm(root, { recursive: true, force: true }); });
  const appId = 'cli_Rework';
  const input = { credentials: { appId, appSecret: 'secret' }, name: 'bot', description: '', managedBy: { appId: 'cli_Manager', openId: 'manager' } };
  const runtime = { confirmExternalStopped: async () => {}, startVerification: async () => {}, collectForwardUnconfirmed: async () => [], activate: async () => {} };
  const verifier = { verify: async ({ event }) => event.valid && !event.wrongUnion ? { appId, ownerOpenId: 'owner', verificationId: event.verificationId, managerVerifiedAt: '2026-11-26T00:00:00.000Z', assertCurrent() {} } : null };
  const agent = { ensure: async ({ ownerOpenId }) => ({ agentId: 'agent-1', cwd: '/agent', ownerOpenId, boundAt: '2026-11-26T00:00:00Z' }) };
  const ownership = { assignRole: async (id, target, expected) => catalog.update(draft => { assert.deepEqual(draft.apps[id], expected); draft.apps[id].target = target; }) };
  return { root, catalog, secretFor, service, appId, input, runtime, verifier, agent, ownership };
}

async function noJournal(root) {
  try { await readFile(join(root, 'imports.v1.json')); return false; }
  catch (error) { if (error.code === 'ENOENT') return true; throw error; }
}

test('C3-返工1-01 extra credential fields are rejected before any persistent write', async t => {
  const { root, catalog, secretFor, service, appId, input } = await fixture(t);
  await assert.rejects(service.createDraft({ ...input, credentials: { ...input.credentials, extra: 'unexpected' } }), /Invalid app credentials/);
  assert.equal(await noJournal(root), true, 'invalid credentials must not write journal');
  assert.deepEqual(catalog.get().apps, {});
  assert.equal(await secretFor(appId).read(), null);
});

test('C3-返工1-02 another event with mismatched union cannot advance interrupted activation', async t => {
  const { catalog, service, appId, input, runtime, verifier, agent, ownership } = await fixture(t);
  await service.createDraft(input); await service.beginHandoff(appId, runtime);
  let activations = 0;
  const deps = { runtime: { ...runtime, activate: async () => { activations++; if (activations === 1) throw new Error('activation uncertain'); } }, verifier, agent, ownership };
  await assert.rejects(service.completeHandoff(appId, { appId, valid: true, verificationId: 'original' }, deps), /activation uncertain/);
  await assert.rejects(service.completeHandoff(appId, { appId, valid: true, verificationId: 'other', wrongUnion: true }, deps));
  assert.equal(activations, 1);
  assert.equal(service.connectionPolicy(appId), 'blocked');
  assert.equal(catalog.get().apps[appId].target.ownerOpenId, 'owner');
});

test('C3-返工1-03 forward cutover stores old listener unconfirmed events before verification starts', async t => {
  const { root, service, appId, input, runtime } = await fixture(t);
  await service.createDraft(input);
  const pending = [{ eventId: 'old-event', observedAt: '2026-11-26T00:00:00Z' }];
  let collectCalls = 0;
  const adapter = { ...runtime, collectForwardUnconfirmed: async () => { collectCalls++; return pending; }, startVerification: async () => {
    const journal = JSON.parse(await readFile(join(root, 'imports.v1.json'), 'utf8'));
    assert.deepEqual(journal.entries[appId].unconfirmed, pending);
  } };
  await service.beginHandoff(appId, adapter);
  assert.equal(collectCalls, 1);
  assert.deepEqual(service.unconfirmed(appId), pending);
});

test('C3-返工1-04 recovery requires the same event, owner and current manager generation', async t => {
  let current = true;
  const { service, appId, input, runtime, agent, ownership } = await fixture(t);
  await service.createDraft(input); await service.beginHandoff(appId, runtime);
  let activations = 0, agentCalls = 0;
  const original = { appId, valid: true, verificationId: 'original' };
  const managerVerifiedAt = '2030-01-01T00:01:00.000Z';
  const expectedInputs = [];
  const verifier = { verify: async ({ event, expected }) => {
    expectedInputs.push(expected);
    return { appId, ownerOpenId: event.owner ?? 'owner', verificationId: event.verificationId,
      managerVerifiedAt: event.managerVerifiedAt ?? managerVerifiedAt,
      assertCurrent() { if (!current) throw new Error('Manager identity changed'); } };
  } };
  const deps = { runtime: { ...runtime, activate: async () => { activations++; if (activations === 1) throw new Error('uncertain'); } }, verifier, ownership, agent: { ensure: async args => { agentCalls++; return agent.ensure(args); } } };
  await assert.rejects(service.completeHandoff(appId, original, deps), /uncertain/);
  await assert.rejects(service.completeHandoff(appId, { ...original, verificationId: 'different' }, deps), /match/);
  await assert.rejects(service.completeHandoff(appId, { ...original, owner: 'other' }, deps), /match/);
  await assert.rejects(service.completeHandoff(appId, { ...original, managerVerifiedAt: '2030-01-01T00:02:00.000Z' }, deps), /match/);
  assert.deepEqual(expectedInputs[1], { verificationId: 'original', managerVerifiedAt });
  assert.equal(activations, 1);
  current = false;
  await assert.rejects(service.completeHandoff(appId, original, deps), /Manager identity changed/);
  assert.equal(activations, 1);
  current = true;
  await service.completeHandoff(appId, original, deps);
  assert.equal(activations, 2);
  assert.equal(agentCalls, 1);
});

test('C3-返工1-05 failed HTTP authentication has no persistent side effects', async t => {
  const { service, root, catalog, secretFor, appId, input } = await fixture(t, { probe: async () => { throw new Error('auth failed'); } });
  await assert.rejects(service.createDraft(input), /auth failed/);
  assert.equal(await noJournal(root), true);
  assert.deepEqual(catalog.get().apps, {});
  assert.equal(await secretFor(appId).read(), null);
});

test('C3-返工1-06 collection failure prevents verification; retry merges evidence and persists late events', async t => {
  const { service, appId, input, runtime, root } = await fixture(t);
  await service.createDraft(input);
  const pending = { eventId: 'one', observedAt: '2026-11-26T00:00:00Z' };
  let started = 0, collected = 0;
  const adapter = { ...runtime, collectForwardUnconfirmed: async () => { collected++; if (collected === 1) throw new Error('snapshot unavailable'); return [pending]; }, startVerification: async () => { started++; if (started === 1) throw new Error('start uncertain'); } };
  await assert.rejects(service.beginHandoff(appId, adapter), /snapshot unavailable/);
  assert.equal(started, 0);
  await assert.rejects(service.beginHandoff(appId, adapter), /start uncertain/);
  await service.beginHandoff(appId, adapter);
  const late = { eventId: 'two', observedAt: '2026-11-26T00:00:01Z' };
  await service.recordUnconfirmed(appId, [late, pending]);
  await assert.rejects(service.recordUnconfirmed(appId, [{ ...pending, observedAt: '2026-11-26T01:00:00Z' }]), /Conflicting/);
  const journal = JSON.parse(await readFile(join(root, 'imports.v1.json'), 'utf8'));
  assert.deepEqual(journal.entries[appId].unconfirmed, [pending, late]);
});

test('C3-返工1-07 manager identity change during agent setup prevents activation', async t => {
  let current = true;
  const { service, appId, input, runtime, agent, ownership, catalog } = await fixture(t);
  await service.createDraft(input); await service.beginHandoff(appId, runtime);
  let activated = 0;
  const verifier = { verify: async () => ({ appId, ownerOpenId: 'owner', verificationId: 'original',
    managerVerifiedAt: '2030-01-01T00:01:00.000Z', assertCurrent() { if (!current) throw new Error('Manager identity changed'); } }) };
  const deps = { runtime: { ...runtime, activate: async () => { activated++; } }, verifier, ownership,
    agent: { ensure: async args => { const target = await agent.ensure(args); current = false; return target; } } };
  await assert.rejects(service.completeHandoff(appId, { appId }, deps), /Manager identity changed/);
  assert.equal(activated, 0);
  assert.equal(catalog.get().apps[appId].target, null);
  assert.equal(service.connectionPolicy(appId), 'blocked');
});

test('C3-返工1-08 original verification identity survives restart before activation retry', async t => {
  const f = await fixture(t);
  const { service, appId, input, runtime, verifier, agent, ownership, root, catalog, secretFor } = f;
  await service.createDraft(input); await service.beginHandoff(appId, runtime);
  const failed = { runtime: { ...runtime, activate: async () => { throw new Error('uncertain'); } }, verifier, agent, ownership };
  await assert.rejects(service.completeHandoff(appId, { appId, valid: true, verificationId: 'original' }, failed), /uncertain/);
  await service.close();
  const reopened = new ImportAppService({ root, catalog, secretFor, withIdentityLock: async work => work(), legacyAppId: async () => null, probe: async () => 'bot' });
  await reopened.load();
  try {
    let activated = 0;
    const deps = { ...failed, runtime: { ...runtime, activate: async () => { activated++; } } };
    await assert.rejects(reopened.completeHandoff(appId, { appId, valid: true, verificationId: 'different' }, deps), /match/);
    await reopened.completeHandoff(appId, { appId, valid: true, verificationId: 'original' }, deps);
    assert.equal(activated, 1);
    assert.equal(reopened.connectionPolicy(appId), 'active');
  } finally { await reopened.close(); }
});

test('C3-返工1-09 old in-flight journal without proof remains blocked and can roll back', async t => {
  const { service, appId, input, runtime, verifier, agent, ownership, root, catalog, secretFor } = await fixture(t);
  await service.createDraft(input); await service.beginHandoff(appId, runtime);
  await assert.rejects(service.completeHandoff(appId, { appId, valid: true, verificationId: 'original' }, { runtime: { ...runtime, activate: async () => { throw new Error('uncertain'); } }, verifier, agent, ownership }), /uncertain/);
  await service.close();
  const { writeFile } = await import('node:fs/promises');
  const path = join(root, 'imports.v1.json');
  const journal = JSON.parse(await readFile(path, 'utf8'));
  delete journal.entries[appId].verification;
  await writeFile(path, JSON.stringify(journal));
  const reopened = new ImportAppService({ root, catalog, secretFor, withIdentityLock: async work => work(), legacyAppId: async () => null, probe: async () => 'bot' });
  await reopened.load();
  try {
    let verifies = 0;
    await assert.rejects(reopened.completeHandoff(appId, { appId, valid: true, verificationId: 'original' }, { runtime, agent, ownership, verifier: { verify: async () => { verifies++; return null; } } }), /reconciliation/);
    assert.equal(verifies, 0);
    assert.equal(reopened.connectionPolicy(appId), 'blocked');
    await reopened.rollback(appId, { stopAndConfirm: async () => {}, collectUnconfirmed: async () => [], restoreExternal: async () => {} });
    assert.equal(reopened.connectionPolicy(appId), 'blocked');
  } finally { await reopened.close(); }
});
