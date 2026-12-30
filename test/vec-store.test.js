import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.js';
import { makeStore } from '../src/memory/store.js';
import { blobToVec, vecToBlob } from '../src/memory/embed.js';

const MODEL = 'openai/text-embedding-3-small';
const DIMS = 4; // toy dims — the math is dimension-agnostic

function vecOf(...nums) {
  return Float32Array.from(nums);
}

test('setVec/getVec roundtrip and same-space filtering', () => {
  const store = makeStore(openDb(':memory:'));
  const id = store.writeMemory({ scope: 'guild', content: 'likes tea' });

  assert.equal(store.getVec(id), null, 'new memory has no vector');
  store.setVec(id, MODEL, DIMS, vecToBlob(vecOf(1, 0, 0, 0)));
  const got = store.getVec(id);
  assert.equal(got.model, MODEL);
  assert.equal(got.dims, DIMS);
  assert.deepEqual([...got.vec], [1, 0, 0, 0]);

  // re-embed overwrites (INSERT OR REPLACE, one row per memory)
  store.setVec(id, MODEL, DIMS, vecToBlob(vecOf(0, 1, 0, 0)));
  assert.deepEqual([...store.getVec(id).vec], [0, 1, 0, 0]);

  // a row living in a different space (model change) is invisible to this space
  const other = store.writeMemory({ scope: 'guild', content: 'stale space' });
  store.setVec(other, 'other/model', DIMS, vecToBlob(vecOf(1, 0, 0, 0)));
  assert.equal(
    store.vecSearch({ vec: vecOf(1, 0, 0, 0), model: MODEL, dims: DIMS })[0].id,
    id,
    'only the current-space row matches'
  );
  assert.equal(
    store.vecSearch({ vec: vecOf(1, 0, 0, 0), model: 'other/model', dims: DIMS })[0].id,
    other,
    'the other space only sees its own row'
  );
});

test('vecSearch ranks by cosine, honors excludeIds and limit', () => {
  const store = makeStore(openDb(':memory:'));
  const a = store.writeMemory({ scope: 'guild', content: 'a' });
  const b = store.writeMemory({ scope: 'guild', content: 'b' });
  const c = store.writeMemory({ scope: 'guild', content: 'c' });
  store.setVec(a, MODEL, DIMS, vecToBlob(vecOf(1, 0, 0, 0)));
  store.setVec(b, MODEL, DIMS, vecToBlob(vecOf(0.9, 0.1, 0, 0)));
  store.setVec(c, MODEL, DIMS, vecToBlob(vecOf(0, 0, 1, 0)));

  const hits = store.vecSearch({ vec: vecOf(1, 0, 0, 0), model: MODEL, dims: DIMS });
  assert.deepEqual(
    hits.map((h) => h.id),
    [a, b, c],
    'best cosine first'
  );
  assert.ok(hits[0].score > hits[1].score && hits[1].score > hits[2].score);

  const withoutA = store.vecSearch({ vec: vecOf(1, 0, 0, 0), model: MODEL, dims: DIMS, excludeIds: [a] });
  assert.deepEqual(
    withoutA.map((h) => h.id),
    [b, c]
  );

  const top1 = store.vecSearch({ vec: vecOf(1, 0, 0, 0), model: MODEL, dims: DIMS, limit: 1 });
  assert.deepEqual(top1.map((h) => h.id), [a]);
});

test('listByIds preserves relevance order and touches hits', () => {
  const store = makeStore(openDb(':memory:'));
  const a = store.writeMemory({ scope: 'guild', content: 'a' });
  const b = store.writeMemory({ scope: 'guild', content: 'b' });
  const before = store.getMemory(a).last_hit_at;
  const rows = store.listByIds([b, a]);
  assert.deepEqual(
    rows.map((r) => r.id),
    [b, a],
    'caller order preserved'
  );
  assert.ok(store.getMemory(a).last_hit_at >= before, 'listByIds counts as a hit by default');
  const untouched = store.getMemory(b).last_hit_at;
  store.listByIds([b], { touch: false });
  assert.equal(store.getMemory(b).last_hit_at, untouched, 'touch:false leaves last_hit_at alone');
  assert.deepEqual(store.listByIds([b, 999999]).map((r) => r.id), [b], 'missing ids skipped');
});

test('deleteMemory cascades the vector; clearChannelData drops channel vectors', () => {
  const store = makeStore(openDb(':memory:'));
  const g = store.writeMemory({ scope: 'guild', content: 'g' });
  const ch = store.writeMemory({ scope: 'channel', channel_id: 'c1', content: 'ch' });
  store.setVec(g, MODEL, DIMS, vecToBlob(vecOf(1, 0, 0, 0)));
  store.setVec(ch, MODEL, DIMS, vecToBlob(vecOf(0, 1, 0, 0)));
  assert.equal(store.vecCount(), 2);

  store.deleteMemory(g);
  assert.equal(store.vecCount(), 1, 'guild vector gone with the memory');

  store.clearChannelData('c1');
  assert.equal(store.vecCount(), 0, 'channel vectors gone with the flush');
});

test('listEmbeddable excludes reference rows', () => {
  const store = makeStore(openDb(':memory:'));
  store.writeMemory({ scope: 'guild', content: 'normal lore' });
  store.writeMemory({ scope: 'guild', content: '[ref:emojis] part 1', kind: 'reference', pinned: true });
  const rows = store.listEmbeddable();
  assert.equal(rows.length, 1);
  assert.match(rows[0].content, /normal lore/);
});
