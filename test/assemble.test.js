import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.js';
import { makeStore } from '../src/memory/store.js';
import { assembleMemoryBlock } from '../src/memory/assemble.js';

const config = { memory: { budgetChars: 10000, guildTop: 10, channelTop: 10, perUserTop: 5 } };

function freshStore() {
  return makeStore(openDb(':memory:'));
}

test('tagged memories are presence-gated; untagged always surface', () => {
  const store = freshStore();
  store.writeMemory({ scope: 'guild', content: 'untagged server lore' });
  store.writeMemory({ scope: 'guild', content: 'aqua-specific fact', user_ids: ['111111111111111111'] });
  store.writeMemory({ scope: 'channel', channel_id: 'c1', content: 'channel bit about kshat', user_ids: ['222222222222222222'] });

  const without = assembleMemoryBlock({
    store,
    config,
    channelId: 'c1',
    authorIds: ['999999999999999999'],
    authorNames: new Map(),
  });
  assert.match(without, /untagged server lore/);
  assert.doesNotMatch(without, /aqua-specific fact/);
  assert.doesNotMatch(without, /channel bit about kshat/);

  const withAqua = assembleMemoryBlock({
    store,
    config,
    channelId: 'c1',
    authorIds: ['111111111111111111', '222222222222222222'],
    authorNames: new Map([
      ['111111111111111111', 'aqua'],
      ['222222222222222222', 'kshat'],
    ]),
  });
  assert.match(withAqua, /aqua-specific fact/);
  assert.match(withAqua, /channel bit about kshat/);
});

test('memory lines carry their ids for update/delete reference', () => {
  const store = freshStore();
  const id = store.writeMemory({ scope: 'guild', content: 'the server motto' });

  const block = assembleMemoryBlock({
    store,
    config,
    channelId: 'c',
    authorIds: ['999999999999999999'],
    authorNames: new Map(),
  });
  assert.match(block, new RegExp(`^- \\[${id}\\] the server motto$`, 'm'));
});

test('user-scope memories still surface only for their owner', () => {
  const store = freshStore();
  store.writeMemory({ scope: 'user', user_id: '111111111111111111', content: 'likes rust' });

  const absent = assembleMemoryBlock({
    store,
    config,
    channelId: 'c',
    authorIds: ['999999999999999999'],
    authorNames: new Map(),
  });
  assert.doesNotMatch(absent, /likes rust/);

  const present = assembleMemoryBlock({
    store,
    config,
    channelId: 'c',
    authorIds: ['111111111111111111'],
    authorNames: new Map([['111111111111111111', 'aqua']]),
  });
  assert.match(present, /Person: aqua \(id 111111111111111111\)/);
  assert.match(present, /likes rust/);
});
