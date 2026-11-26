import { test } from 'node:test';
import assert from 'node:assert/strict';
import { roleText } from '../../server/core/route.ts';

test('B5-owner private messages accept registered creator and reject other app identity and other people', () => {
  const message = { chatType:'p2p', senderType:'user', senderOpenId:'creator-new-app', text:'hello', mentions:[] };
  assert.equal(roleText(message, 'creator-new-app', 'bot'), 'hello');
  for (const sender of ['creator-manager-app','other-user']) {
    assert.equal(roleText({...message, senderOpenId:sender}, 'creator-new-app', 'bot'), null);
  }
  assert.equal(roleText({...message,senderType:'app'},'creator-new-app','bot'),null);
});
