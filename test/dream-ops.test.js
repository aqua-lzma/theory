import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.js';
import { makeStore } from '../src/memory/store.js';
import { applyDreamOps, buildDreamPrompt, parseDreamOps } from '../src/memory/dream.js';

test('parseDreamOps extracts the ops object from noisy model output', () => {
  const text = 'thinking...\n```json\n{"ops":[{"type":"delete","ids":[3]}]}\n```\ndone';
  assert.deepEqual(parseDreamOps(text), [{ type: 'delete', ids: [3] }]);
  assert.deepEqual(parseDreamOps('no json here'), []);
  assert.deepEqual(parseDreamOps('{"nope":1}'), []);
});

test('buildDreamPrompt reports store usage and prunes only when over cap', () => {
  const under = buildDreamPrompt({
    memories: ['[1] scope=guild kind=fact strength=1.00 :: lore'],
    worldLines: [],
    sinceIso: '2026-01-01T00:00:00.000Z',
    storeStats: { total: 50, guild: 20, channel: 20, user: 10 },
    caps: { guild: 100, channel: 100, user: 100 },
  });
  assert.match(under, /== STORE ==/);
  assert.match(under, /guild: 20\/100, channel: 20\/100, user: 10\/100/);
  assert.doesNotMatch(under, /over cap/i);

  const over = buildDreamPrompt({
    memories: [],
    worldLines: [],
    sinceIso: '2026-01-01T00:00:00.000Z',
    storeStats: { total: 250, guild: 110, channel: 40, user: 100 },
    caps: { guild: 100, channel: 100, user: 100 },
  });
  assert.match(over, /over cap \(guild\)/);
  assert.match(over, /at least 10 of the least valuable/);
  assert.match(over, /Pinned and reference rows are exempt/);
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
