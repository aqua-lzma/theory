import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.js';
import { makeStore } from '../src/memory/store.js';
import { createDiscordTools } from '../src/llm/tools/discord.js';
import {
  cacheFrictionWindow,
  cacheRowToTranscript,
  renderFrictionWindow,
} from '../src/memory/dream.js';

const ISO = (h, m) => `2026-01-01T${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:00.000Z`;

function seed(store) {
  const rows = [
    { id: 'm1', channel_id: 'c1', channel_name: 'general', author_id: '1', author_name: 'aqua', content: 'the fermentation tunnel incident', created_at: ISO(10, 0) },
    { id: 'm2', channel_id: 'c1', channel_name: 'general', author_id: '2', author_name: 'kshat', content: 'no idea what you mean', created_at: ISO(10, 5) },
    { id: 'm3', channel_id: 'c2', channel_name: 'bot-commands', author_id: '1', author_name: 'aqua', content: 'fermentation again??', created_at: ISO(11, 0) },
    { id: 'm4', channel_id: 'c2', channel_name: 'bot-commands', author_id: '99', author_name: 'Theory-chan', content: 'sure thing', created_at: ISO(11, 2) },
  ];
  for (const r of rows) store.putMessage(r);
  return rows;
}

test('putMessage/updateMessage/deleteMessage keep the row and its fts row in step', () => {
  const store = makeStore(openDb(':memory:'));
  seed(store);
  assert.equal(store.messageCount(), 4);

  // update: content changes, fts re-indexes, edited_at stamped
  store.updateMessage('m1', 'the fermentation tunnel incident, day two');
  const updated = store.searchMessages({ query: 'tunnel' })[0];
  assert.match(updated.content, /day two/);
  assert.ok(updated.edited_at, 'edited_at stamped');
  assert.equal(store.searchMessages({ query: 'tunnel' }).length, 1, 'only m1 mentions tunnels');

  store.deleteMessage('m1');
  assert.equal(store.messageCount(), 3);
  assert.equal(store.searchMessages({ query: 'fermentation' }).length, 1);
});

test('searchMessages: implicit AND across tokens, filters, newest first', () => {
  const store = makeStore(openDb(':memory:'));
  seed(store);

  assert.deepEqual(
    store.searchMessages({ query: 'fermentation' }).map((r) => r.id),
    ['m3', 'm1'],
    'newest first, both channels'
  );
  assert.deepEqual(
    store.searchMessages({ query: 'fermentation tunnel' }).map((r) => r.id),
    ['m1'],
    'both tokens must hit the same message'
  );
  assert.deepEqual(store.searchMessages({ query: 'fermentation', channel_id: 'c2' }).map((r) => r.id), ['m3']);
  assert.deepEqual(store.searchMessages({ query: 'fermentation', author_id: '1' }).map((r) => r.id), ['m3', 'm1']);
  assert.deepEqual(store.searchMessages({ query: 'fermentation', after: '2026-01-01T10:30:00Z' }).map((r) => r.id), ['m3']);
  assert.deepEqual(store.searchMessages({ query: 'sure' }).length, 1, 'bot messages are cached too');

  // punctuation and FTS5 syntax are stripped from tokens
  assert.deepEqual(
    store.searchMessages({ query: '"fermentation" tunnel* (tunnel)' }).map((r) => r.id),
    ['m1'],
    'query syntax chars stripped'
  );
  assert.deepEqual(store.searchMessages({ query: '!!!' }), [], 'no usable tokens -> no results');
  assert.throws(() => store.searchMessages({ query: '   ' }), 'empty query rejected');
});

test('searchMessages: before/after accept snowflake ids, pagination works', () => {
  const store = makeStore(openDb(':memory:'));
  seed(store);
  // m2 (10:05) as snowflake; messages after it
  const m2Snowflake = ((BigInt(Date.parse(ISO(10, 5)) - 1420070400000) << 22n)).toString();
  assert.deepEqual(
    store.searchMessages({ query: 'fermentation', after: m2Snowflake }).map((r) => r.id),
    ['m3']
  );

  // limit + offset
  assert.deepEqual(
    store.searchMessages({ query: 'a', limit: 1 }).length,
    0,
    'single letters match no FTS token here'
  );
  assert.deepEqual(
    store.searchMessages({ query: 'fermentation', limit: 1 }).map((r) => r.id),
    ['m3']
  );
  assert.deepEqual(
    store.searchMessages({ query: 'fermentation', limit: 1, offset: 1 }).map((r) => r.id),
    ['m1'],
    'offset paginates'
  );
});

test('search_messages tool reads the cache with channel/author filters', async () => {
  const store = makeStore(openDb(':memory:'));
  seed(store);
  const tools = createDiscordTools({
    client: {},
    config: {},
    llm: {},
    store,
    current: { channel: { id: 'c1' } },
  });
  const search = tools.find((t) => t.name === 'search_messages');
  const res = await search.handler({ query: 'fermentation' });
  assert.equal(res.mode, 'cache');
  assert.equal(res.count, 2);
  assert.equal(res.results[0].channel, 'bot-commands');
  assert.equal(res.results[0].author, 'aqua');

  const perChannel = await search.handler({ query: 'fermentation', channel_id: 'c1' });
  assert.equal(perChannel.count, 1);
  assert.equal(perChannel.results[0].channel, 'general');
});

test('putMessage is an upsert: re-putting new content updates and re-indexes', () => {
  const store = makeStore(openDb(':memory:'));
  const rows = seed(store);
  // re-put m2 with edited content (simulating a backfill repair after downtime)
  store.putMessage({ ...rows[1], content: 'jk I fixed it' });
  assert.equal(store.messageCount(), 4, 'no duplicate row');
  const hit = store.searchMessages({ query: 'fixed' })[0];
  assert.equal(hit.id, 'm2', 'new content is searchable');
  assert.ok(hit.edited_at, 'edit stamped');
  assert.equal(store.searchMessages({ query: 'mean' }).length, 0, 'old content de-indexed');
  // re-put with identical content: no-op (edited_at untouched)
  const before = store.searchMessages({ query: 'fixed' })[0].edited_at;
  store.putMessage({ ...rows[1], content: 'jk I fixed it' });
  assert.equal(store.searchMessages({ query: 'fixed' })[0].edited_at, before);
});

test('updateMessage on an uncached id creates no orphan fts row', () => {
  const store = makeStore(openDb(':memory:'));
  seed(store);
  store.updateMessage('m99', 'ghost edit');
  assert.equal(store.messageCount(), 4, 'no row created');
  assert.equal(store.searchMessages({ query: 'ghost' }).length, 0, 'no orphan fts row');
});

test('messagesSince keeps the NEWEST rows; friction window groups chronologically', () => {
  const store = makeStore(openDb(':memory:'));
  seed(store);
  // cap of 2 from the newest end: m4 (11:02) and m3 (11:00)
  const rows = store.messagesSince('2026-01-01T00:00:00Z', 2);
  assert.deepEqual(
    rows.map((r) => r.id),
    ['m4', 'm3'],
    'newest first from the store'
  );

  const win = cacheFrictionWindow({ store, sinceMs: 0 });
  assert.deepEqual(
    win.map((c) => c.name),
    ['bot-commands', 'general'],
    'grouped by channel, most recent channel first'
  );
  assert.deepEqual(
    win[0].messages.map((r) => r.id),
    ['m3', 'm4'],
    'chronological within a channel'
  );
});

test('countSearchMessages totals the same query without the limit', () => {
  const store = makeStore(openDb(':memory:'));
  seed(store);
  assert.equal(store.countSearchMessages({ query: 'fermentation' }), 2);
  assert.equal(
    store.countSearchMessages({ query: 'fermentation', channel_id: 'c1' }),
    1,
    'filters apply to the count too'
  );
  assert.equal(store.countSearchMessages({ query: '!!!' }), 0);
});

test('putMessages batch inserts in one go', () => {
  const store = makeStore(openDb(':memory:'));
  const rows = [
    { id: 'a', channel_id: 'c', author_id: '1', content: 'alpha', created_at: ISO(9, 0) },
    { id: 'b', channel_id: 'c', author_id: '1', content: 'beta', created_at: ISO(9, 1) },
  ];
  store.putMessages(rows);
  assert.equal(store.messageCount(), 2);
  assert.equal(store.searchMessages({ query: 'alpha' }).length, 1);
});

test('retro friction window renders straight from cache rows', () => {
  const rows = seed(makeStore(openDb(':memory:'))).map((r) => ({
    ...r,
    created_at: r.created_at,
    edited_at: null,
  }));
  const text = renderFrictionWindow(
    [
      { name: 'general', messages: rows.filter((r) => r.channel_id === 'c1') },
      { name: 'bot-commands', messages: rows.filter((r) => r.channel_id === 'c2') },
    ],
    { selfId: '99', selfName: 'Theory-chan', map: cacheRowToTranscript }
  );
  assert.match(text, /# general/);
  // formatTimestamp renders local time — pin the content, not the clock
  assert.match(text, /\] aqua \(1\): the fermentation tunnel incident/);
  assert.match(text, /\] Theory-chan \(99\) \[you\]: sure thing/);
  // mention rendering is absent for cache rows without mention data — ids stay raw
  assert.doesNotMatch(text, /<@/);
});
