import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  blobToVec,
  cosineSimilarity,
  dedupPairs,
  mergeHybridResults,
  vecToBlob,
} from '../src/memory/embed.js';

test('vecToBlob / blobToVec roundtrip through Float32 precision', () => {
  const vec = Float32Array.from([1.5, -2.25, 0.000001, 12345.678]);
  const back = blobToVec(vecToBlob(vec));
  assert.equal(back.length, 4);
  for (let i = 0; i < 4; i++) assert.ok(Math.abs(back[i] - vec[i]) < 1e-5);
  // odd byte length floors, never throws
  const b = Buffer.alloc(10);
  assert.equal(blobToVec(b).length, 2);
});

test('cosineSimilarity: identity, opposite, orthogonal, length mismatch', () => {
  const a = Float32Array.from([1, 0, 2]);
  assert.ok(Math.abs(cosineSimilarity(a, a) - 1) < 1e-6);
  assert.ok(Math.abs(cosineSimilarity(a, Float32Array.from([-1, 0, -2])) + 1) < 1e-6);
  assert.equal(cosineSimilarity(a, Float32Array.from([0, 1, 0])), 0);
  assert.equal(cosineSimilarity(a, Float32Array.from([1, 2])), 0);
  assert.equal(cosineSimilarity(null, a), 0);
  assert.equal(cosineSimilarity(Float32Array.from([0, 0]), a), 0, 'zero vector scores 0');
});

test('dedupPairs finds near-duplicates above the threshold, best first', () => {
  const rows = [
    { id: 1, vec: Float32Array.from([1, 0, 0]) },
    { id: 2, vec: Float32Array.from([0.99, 0.1, 0]) }, // ~0.995 to 1
    { id: 3, vec: Float32Array.from([0, 1, 0]) }, // unrelated
    { id: 4, vec: Float32Array.from([0.98, 0.15, 0]) }, // ~0.988 to 1, ~0.9997 to 2
  ];
  const pairs = dedupPairs(rows, { threshold: 0.95 });
  assert.deepEqual(
    pairs.map(([a, b]) => [a, b]),
    [
      [2, 4],
      [1, 2],
      [1, 4],
    ]
  );
  assert.ok(pairs[0][2] > pairs[1][2], 'sorted by score desc');
  assert.deepEqual(dedupPairs(rows, { threshold: 0.999999 }), [], 'strict threshold drops all');
});

test('mergeHybridResults dedupes and respects the cap', () => {
  const vecHits = [
    { id: 7, score: 0.9, content: 'semantic' },
    { id: 3, score: 0.8, content: 'semantic two' },
  ];
  const keywordHits = [
    { id: 3, content: 'also keyword hit for same row' },
    { id: 9, content: 'keyword only' },
    { id: 12, content: 'keyword only 2' },
  ];
  const merged = mergeHybridResults(vecHits, keywordHits, 10);
  assert.deepEqual(
    merged.map((r) => r.id),
    [7, 3, 9, 12]
  );
  assert.equal(mergeHybridResults(vecHits, keywordHits, 3).length, 3, 'cap enforced');
  assert.deepEqual(mergeHybridResults([], keywordHits, 10).map((r) => r.id), [3, 9, 12]);
});
