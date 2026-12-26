'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { ConfirmStore } = require('../src/confirm');

test('ConfirmStore binds confirmations to actor and consumes once', () => {
  let now = 1000;
  const store = new ConfirmStore({ ttlMs: 500, now: () => now, randomBytes: () => Buffer.from('a1b2c3d4e5f60708', 'hex') });
  try {
    const id = store.create({ kind: 'mc-action', payload: { server: 'home', action: 'stop' }, userId: 'u1', guildId: 'g1' });
    assert.equal(id, 'a1b2c3d4e5f60708');

    const wrongUser = store.get(id, { userId: 'u2', guildId: 'g1' });
    assert.equal(wrongUser.ok, false);
    assert.equal(wrongUser.reason, 'forbidden');
    assert.equal(store.get(id, { userId: 'u1', guildId: 'g2' }).reason, 'forbidden');

    const taken = store.take(id, { userId: 'u1', guildId: 'g1' });
    assert.equal(taken.ok, true);
    assert.deepEqual(taken.entry.payload, { server: 'home', action: 'stop' });
    assert.equal(store.take(id, { userId: 'u1', guildId: 'g1' }).reason, 'missing');
  } finally {
    store.stop();
  }
});

test('ConfirmStore expires entries and cleanup removes them', () => {
  let now = 100;
  const store = new ConfirmStore({ ttlMs: 50, now: () => now, cleanupMs: 100000 });
  try {
    const id = store.create({ kind: 'test', payload: {}, userId: 'u', guildId: 'g' });
    now = 150;
    assert.equal(store.get(id, { userId: 'u', guildId: 'g' }).ok, true);
    now = 151;
    assert.equal(store.get(id, { userId: 'u', guildId: 'g' }).reason, 'expired');
    const id2 = store.create({ kind: 'test', payload: {}, userId: 'u', guildId: 'g' });
    now = 300;
    store.cleanup();
    assert.equal(store.pending.has(id2), false);
  } finally {
    store.stop();
  }
});
