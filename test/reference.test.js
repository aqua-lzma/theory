import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chunkRef } from '../src/memory/reference.js';

test('chunkRef emits one item per line so the world-diff can parse them back', () => {
  const chunks = chunkRef(
    '[ref:channels]',
    ['#a (111111111111111111)', '#b (222222222222222222)', '#c (333333333333333333)'],
    60
  );
  const items = [];
  for (const { content } of chunks) {
    for (const line of content.split('\n').slice(1)) {
      assert.match(line, /^#[^\s(]+ \(\d+\)$/);
      items.push(line);
    }
  }
  assert.deepEqual(items, ['#a (111111111111111111)', '#b (222222222222222222)', '#c (333333333333333333)']);
});
