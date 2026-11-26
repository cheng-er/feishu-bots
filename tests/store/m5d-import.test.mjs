import test from 'node:test';
import assert from 'node:assert/strict';

test('M5d-01 preflight rejects invalid and duplicate credentials before probe', async () => {
  const module = await import('../../server/bots/import-app.ts').catch(() => null);
  assert.ok(module, 'import preflight must exist');
  let calls = 0;
  const probe = async () => { calls++; return 'bot'; };
  const existing = ['cli_Existing'];
  await assert.rejects(module.preflightImport({ appId: 'bad', appSecret: 'secret' }, existing, probe));
  await assert.rejects(module.preflightImport({ appId: 'cli_existing', appSecret: 'secret' }, existing, probe));
  await assert.rejects(module.preflightImport({ appId: 'cli_new', appSecret: '' }, existing, probe));
  assert.equal(calls, 0);
  assert.equal(await module.preflightImport({ appId: 'cli_new', appSecret: 'secret' }, existing, probe), 'bot');
  assert.equal(calls, 1);
  await assert.rejects(module.preflightImport({ appId: 'cli_new', appSecret: 'wrong' }, existing, async () => { throw new Error('auth'); }), /auth/);
});
