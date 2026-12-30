import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.js';
import { makeStore } from '../src/memory/store.js';
import { assembleMemoryBlock } from '../src/memory/assemble.js';

const config = {
  memory: { budgetChars: 10000, guildTop: 10, channelTop: 10, perUserTop: 5 },
  embedding: { related: 5 },
};

function freshStore() {
  return makeStore(openDb(':memory:'));
}

test('tagged memories are presence-gated; untagged always surface', () => {
  const store = freshStore();
  store.writeMemory({ scope: 'guild', content: 'untagged server lore' });
  store.writeMemory({ scope: 'guild', content: 'alice-specific fact', user_ids: ['111111111111111111'] });
  store.writeMemory({ scope: 'channel', channel_id: 'c1', content: 'channel bit about kate', user_ids: ['222222222222222222'] });

  const without = assembleMemoryBlock({
    store,
    config,
    channelId: 'c1',
    authorIds: ['999999999999999999'],
    authorNames: new Map(),
  });
  assert.match(without, /untagged server lore/);
  assert.doesNotMatch(without, /alice-specific fact/);
  assert.doesNotMatch(without, /channel bit about kate/);

  const withAqua = assembleMemoryBlock({
    store,
    config,
    channelId: 'c1',
    authorIds: ['111111111111111111', '222222222222222222'],
    authorNames: new Map([
      ['111111111111111111', 'alice'],
      ['222222222222222222', 'kate'],
    ]),
  });
  assert.match(withAqua, /alice-specific fact/);
  assert.match(withAqua, /channel bit about kate/);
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
    authorNames: new Map([['111111111111111111', 'alice']]),
  });
  assert.match(present, /Person: alice \(id 111111111111111111\)/);
  assert.match(present, /likes rust/);
});

test('Related section surfaces relevance-pulled rows not already present', () => {
  const store = freshStore();
  // a channel memory of a DIFFERENT channel: outside this block's deterministic
  // channel section, so only the Related section can surface it
  const elsewhere = store.writeMemory({ scope: 'channel', channel_id: 'c2', content: 'the fermentation tunnel incident' });
  const pinnedHere = store.writeMemory({ scope: 'channel', channel_id: 'c', content: 'this channel runs a game night' });

  const block = assembleMemoryBlock({
    store,
    config,
    channelId: 'c',
    authorIds: ['999999999999999999'],
    authorNames: new Map(),
    relatedRows: [store.getMemory(elsewhere), store.getMemory(pinnedHere)],
  });
  assert.match(block, /## Related \(surfaced by relevance\)/);
  assert.match(block, new RegExp(`- \\[${elsewhere}\\] the fermentation tunnel incident$`, 'm'));
  assert.equal((block.match(/fermentation tunnel incident/g) || []).length, 1);
  const relatedPart = block.split('## Related')[1] || '';
  assert.ok(!relatedPart.includes(`[${pinnedHere}]`), 'the already-included channel row is not repeated');
});

test('Related rows already in the deterministic block are not repeated', () => {
  const store = freshStore();
  const id = store.writeMemory({ scope: 'guild', content: 'the server motto' });

  const block = assembleMemoryBlock({
    store,
    config,
    channelId: 'c',
    authorIds: ['999999999999999999'],
    authorNames: new Map(),
    relatedRows: [store.getMemory(id)],
  });
  assert.equal((block.match(/the server motto/g) || []).length, 1, 'shown exactly once');
  assert.doesNotMatch(block, /## Related/);
});

test('Related rows are presence-gated like everything else', () => {
  const store = freshStore();
  const tagged = store.writeMemory({
    scope: 'guild',
    content: 'aquas secret project',
    user_ids: ['111111111111111111'],
  });

  const block = assembleMemoryBlock({
    store,
    config,
    channelId: 'c',
    authorIds: ['999999999999999999'],
    authorNames: new Map(),
    relatedRows: [store.getMemory(tagged)],
  });
  assert.doesNotMatch(block, /secret project/, 'an absent persons row stays hidden');

  const withAqua = assembleMemoryBlock({
    store,
    config,
    channelId: 'c',
    authorIds: ['111111111111111111'],
    authorNames: new Map([['111111111111111111', 'alice']]),
    relatedRows: [store.getMemory(tagged)],
  });
  assert.match(withAqua, /secret project/);
});

test('Related respects the configured cap and the leftover budget', () => {
  const store = freshStore();
  const deterministic = [];
  for (let i = 0; i < 8; i++) deterministic.push(store.writeMemory({ scope: 'guild', content: `top lore ${i} `.repeat(30) }));
  const related = [];
  for (let i = 0; i < 5; i++) related.push(store.writeMemory({ scope: 'channel', channel_id: 'c2', content: `related lore ${i} `.repeat(20) }));
  const relatedRows = related.map((id) => store.getMemory(id));

  const capped = assembleMemoryBlock({
    store,
    config: { ...config, embedding: { related: 3 } },
    channelId: 'c',
    authorIds: ['999999999999999999'],
    authorNames: new Map(),
    relatedRows,
  });
  assert.equal((capped.match(/^- \[\d+\]/gm) || []).length, 8 + 3, '8 deterministic tops + 3 related (cap)');

  const tight = assembleMemoryBlock({
    store,
    config: { ...config, memory: { ...config.memory, budgetChars: 900 } },
    channelId: 'c',
    authorIds: ['999999999999999999'],
    authorNames: new Map(),
    relatedRows,
  });
  assert.doesNotMatch(tight, /## Related/, 'no leftover budget -> no Related section');
  assert.ok(tight.length <= 950, 'budget respected with the truncation marker');
});
