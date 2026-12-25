import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.js';
import { makeStore } from '../src/memory/store.js';
import { applyDreamOps, parseDreamOps } from '../src/memory/dream.js';

test('parseDreamOps extracts the ops object from noisy model output', () => {
  const text = 'thinking...\n```json\n{"ops":[{"type":"delete","ids":[3]}]}\n```\ndone';
  assert.deepEqual(parseDreamOps(text), [{ type: 'delete', ids: [3] }]);
  assert.deepEqual(parseDreamOps('no json here'), []);
  assert.deepEqual(parseDreamOps('{"nope":1}'), []);
});

test('applyDreamOps merges, writes, decays and counts invalid ops', () => {
  const store = makeStore(openDb(':memory:'));
  const keep = store.writeMemory({ scope: 'user', user_id: '1', content: 'likes tea' });
  const dup = store.writeMemory({ scope: 'user', user_id: '1', content: 'really likes tea' });

  const stats = applyDreamOps({
    store,
    ops: [
      { type: 'merge', ids: [keep, dup], content: 'likes tea (especially green)' },
      { type: 'promote', ids: [keep] },
      { type: 'decay', ids: [keep] },
      { type: 'bogus' },
      { type: 'write', scope: 'galaxy', content: 'unknown op type now' },
    ],
  });

  assert.equal(store.getMemory(dup), undefined, 'merged duplicate must be deleted');
  assert.equal(store.getMemory(keep).content, 'likes tea (especially green)');
  const promoted = store.guildTop(10).find((m) => m.id === keep);
  assert.ok(promoted, 'promote must move the memory to guild scope');
  assert.equal(promoted.scope, 'guild');
  assert.equal(stats.merge, 1);
  assert.equal(stats.promote, 1);
  assert.equal(stats.decay, 1);
  assert.equal(stats.invalid, 2);
});
