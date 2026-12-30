import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.js';
import { makeStore } from '../src/memory/store.js';
import {
  applyDreamOps,
  buildDreamPrompt,
  buildRetroPrompt,
  findUntaggedMentions,
  nextCurateScope,
  parseDreamOps,
  renderFrictionWindow,
  restMessageToTranscript,
} from '../src/memory/dream.js';

test('parseDreamOps extracts the ops object from noisy model output', () => {
  const text = 'thinking...\n```json\n{"ops":[{"type":"delete","ids":[3]}]}\n```\ndone';
  assert.deepEqual(parseDreamOps(text), [{ type: 'delete', ids: [3] }]);
  assert.deepEqual(parseDreamOps('no json here'), []);
  assert.deepEqual(parseDreamOps('{"nope":1}'), []);
});

test('findUntaggedMentions spots named-but-untagged rows, skips tagged and substring hits', () => {
  const directory = [
    { user_id: '111', display_name: 'aqua' },
    { user_id: '222', display_name: 'Bo' }, // too short — ignored
    { user_id: '333', display_name: 'Kshat' },
  ];
  const rows = [
    { id: 1, content: 'aqua runs the game night', users: [] }, // untagged mention -> hit
    { id: 2, content: 'aqua likes tea', users: ['111'] }, // already tagged -> skip
    { id: 3, content: 'aquarium hobby grows', users: [] }, // substring inside a word -> skip
    { id: 4, content: 'Kshat owes aqua a game', users: [] }, // first boundary hit wins (Kshat)
    { id: 5, content: 'nothing here', users: [] }, // no mention
  ];
  const found = findUntaggedMentions(rows, directory);
  assert.deepEqual(
    found.map((f) => [f.id, f.userId, f.name]),
    [
      [1, '111', 'aqua'],
      [4, '333', 'Kshat'],
    ]
  );
  assert.deepEqual(findUntaggedMentions([], directory), []);
});

test('applyDreamOps tag op unions tags, verifies content + suggestion list', () => {
  const store = makeStore(openDb(':memory:'));
  const id = store.writeMemory({ scope: 'guild', content: 'Kshat runs the game night', user_ids: ['1111111111111111111'] });
  const other = store.writeMemory({ scope: 'guild', content: 'nothing here' });

  // directory entries so the store can resolve display names
  store.upsertUser({ user_id: '3333333333333333333', username: 'kshat', display_name: 'Kshat', avatar_url: null });
  store.upsertUser({ user_id: '4444444444444444444', username: 'unrelated', display_name: 'Unrelated', avatar_url: null });

  const stats = applyDreamOps({
    store,
    ops: [
      { type: 'tag', ids: [id], user_ids: ['3333333333333333333'] }, // suggested + named -> applies
      { type: 'tag', ids: [id], user_ids: ['4444444444444444444'] }, // suggested? no -> refused
      { type: 'tag', ids: [other], user_ids: ['3333333333333333333'] }, // suggested but content silent -> refused
      { type: 'tag', ids: [id], user_ids: ['not-an-id'] },
    ],
    allowedTypes: ['tag'],
    allowedTags: new Set([`${id}:3333333333333333333`, `${other}:3333333333333333333`]),
  });

  assert.equal(stats.tag, 1, 'only the suggested + content-backed pair lands');
  assert.equal(stats.invalid, 3);
  const row = store.getMemory(id);
  assert.deepEqual(
    row.users.sort(),
    ['1111111111111111111', '3333333333333333333'],
    'existing tag survives, suggestion added'
  );
  assert.deepEqual(store.getMemory(other).users, [], 'invented tags never land');
});

test('buildDreamPrompt renders duplicate pairs and tag repair sections', () => {
  const prompt = buildDreamPrompt({
    memories: [],
    worldLines: [],
    curateScope: 'guild',
    curateLines: [],
    longLines: [],
    dupPairs: ['[7] likes tea\n  ↔ [9] really likes tea (similarity 0.98)'],
    tagRepairs: ['[7] mentions aqua (111) not tagged :: aqua runs the game night'],
    sinceIso: '2026-01-01T00:00:00.000Z',
    storeStats: { total: 2, guild: 2, channel: 0, user: 0 },
    caps: { guild: 100, channel: 100, user: 100 },
  });
  assert.match(prompt, /== DUPLICATE PAIRS ==/);
  assert.match(prompt, /↔ \[9\]/);
  assert.match(prompt, /== TAG REPAIR ==/);
  assert.match(prompt, /mentions aqua \(111\) not tagged/);

  const bare = buildDreamPrompt({
    memories: [],
    worldLines: [],
    sinceIso: '2026-01-01T00:00:00.000Z',
  });
  assert.doesNotMatch(bare, /== DUPLICATE PAIRS|== TAG REPAIR/);
});

test('nextCurateScope rotates guild -> channel -> user -> guild', () => {
  assert.equal(nextCurateScope(null), 'guild'); // unknown cursor starts at guild
  assert.equal(nextCurateScope('guild'), 'channel');
  assert.equal(nextCurateScope('channel'), 'user');
  assert.equal(nextCurateScope('user'), 'guild');
});

test('buildDreamPrompt renders the curate slice and long-memory sections', () => {
  const prompt = buildDreamPrompt({
    memories: ['[1] scope=guild kind=fact strength=1.00 :: lore'],
    worldLines: [],
    curateScope: 'channel',
    curateLines: ['[2] scope=channel strength=0.40 :: ch lore', '[3] scope=channel strength=0.60 :: ch lore 2'],
    longLines: ['[4] ' + 'x'.repeat(300)],
    sinceIso: '2026-01-01T00:00:00.000Z',
    storeStats: { total: 4, guild: 1, channel: 2, user: 1 },
    caps: { guild: 100, channel: 100, user: 100 },
  });
  assert.match(prompt, /== CURATE \(scope: channel\) ==/);
  assert.match(prompt, /\[2\] scope=channel strength=0\.40 :: ch lore/);
  assert.match(prompt, /== LONG MEMORIES ==/);
  assert.match(prompt, /\[4\] xxxx/);

  const without = buildDreamPrompt({
    memories: [],
    worldLines: [],
    curateScope: 'user',
    curateLines: [],
    longLines: [],
    sinceIso: '2026-01-01T00:00:00.000Z',
    storeStats: { total: 0, guild: 0, channel: 0, user: 0 },
    caps: { guild: 100, channel: 100, user: 100 },
  });
  assert.doesNotMatch(without, /== CURATE|== LONG/);
});

test('applyDreamOps honors allowedTypes, compress and write ops', () => {
  const store = makeStore(openDb(':memory:'));
  const bloated = store.writeMemory({ scope: 'guild', content: 'x'.repeat(300) });

  // librarian call: compress allowed, write refused
  let stats = applyDreamOps({
    store,
    ops: [
      { type: 'compress', ids: [bloated], content: 'short now' },
      { type: 'write', scope: 'guild', content: 'hallucinated lore' },
    ],
    allowedTypes: ['merge', 'delete', 'decay', 'promote', 'compress'],
  });
  assert.equal(store.getMemory(bloated).content, 'short now');
  assert.equal(stats.compress, 1);
  assert.equal(stats.invalid, 1);
  assert.equal(store.stats().total, 1, 'refused write must not create a row');
  assert.deepEqual(stats.reembed, [bloated], 'compress marks the row for re-embedding');

  // retro call: write allowed (with per-person tags), over-length refused
  stats = applyDreamOps({
    store,
    ops: [
      { type: 'write', scope: 'user', content: 'prefers short answers', user_ids: ['1461518240147570814'] },
      { type: 'write', scope: 'guild', content: 'y'.repeat(1001) },
      { type: 'promote', ids: [1] },
    ],
    allowedTypes: ['write', 'delete', 'merge'],
    maxContentChars: 1000,
  });
  assert.equal(stats.write, 1);
  assert.equal(stats.invalid, 2, 'over-length write and disallowed promote are invalid');
  const written = store.listCurateCandidates('user', 10).find((m) => m.content === 'prefers short answers');
  assert.ok(written, 'user-scope write must land');
  assert.equal(written.source, 'dream');
  assert.equal(written.user_id, '1461518240147570814', 'user-scope write must name the person');
  assert.ok(stats.reembed.includes(written.id), 'write marks the new row for embedding');
});

test('applyDreamOps tracks dirty vectors: merge re-embeds the survivor only', () => {
  const store = makeStore(openDb(':memory:'));
  const keep = store.writeMemory({ scope: 'guild', content: 'likes tea' });
  const dup = store.writeMemory({ scope: 'guild', content: 'really likes tea' });
  const untouched = store.writeMemory({ scope: 'guild', content: 'runs the game night' });

  const stats = applyDreamOps({
    store,
    ops: [{ type: 'merge', ids: [keep, dup], content: 'likes tea (especially green)' }],
    allowedTypes: ['merge', 'delete'],
  });

  assert.equal(store.getMemory(dup), undefined, 'absorbed row deleted (vector cascades with it)');
  assert.equal(store.getVec(dup), null, 'absorbed row has no vector');
  assert.deepEqual(stats.reembed, [keep], 'only the survivor needs re-embedding');
  assert.equal(store.getMemory(untouched).content, 'runs the game night');
});

test('buildRetroPrompt renders the friction window and existing lore', () => {
  const prompt = buildRetroPrompt({
    windowText: '# general\n[12:00] aqua (1): stop doing that',
    loreLines: ['[9] guild: likes cheap ramen'],
    sinceIso: '2026-01-01T00:00:00.000Z',
  });
  assert.match(prompt, /== FRICTION WINDOW/);
  assert.match(prompt, /# general/);
  assert.match(prompt, /\[12:00\] aqua \(1\): stop doing that/);
  assert.match(prompt, /== EXISTING LORE ==/);
  assert.match(prompt, /\{"ops":\[\]\} is a valid answer/);
});

test('restMessageToTranscript maps REST JSON into transcript shape', () => {
  const m = restMessageToTranscript({
    id: 'm1',
    author: { id: '99', username: 'TheoryBot', global_name: 'Theory-chan', bot: true },
    member: { nick: 'Theory' },
    content: 'hi <@1461518240147570814>',
    timestamp: '2026-01-01T12:00:00.000Z',
    referenced_message: { id: 'm0' },
    attachments: [{ id: 'a1', filename: 'cat.png' }],
    embeds: [{ title: 'embed title' }],
    mentions: [{ id: '1461518240147570814', username: 'aqua', global_name: null }],
  });
  assert.equal(m.author.globalName, 'Theory-chan');
  assert.equal(m.member.displayName, 'Theory');
  assert.equal(m.createdTimestamp, Date.parse('2026-01-01T12:00:00.000Z'));
  assert.equal(m.reference.messageId, 'm0');
  assert.equal([...m.attachments.values()][0].name, 'cat.png');
  assert.equal([...m.mentions.users.values()][0].globalName, 'aqua');
});

test('renderFrictionWindow renders per-channel sections and tags the bot', () => {
  const mk = (id, authorId, content, ts, extra = {}) => ({
    id,
    author: { id: authorId, username: `u${authorId}`, global_name: null, bot: authorId === '99' },
    content,
    timestamp: ts,
    ...extra,
  });
  const text = renderFrictionWindow(
    [
      {
        name: 'general',
        messages: [
          mk('m1', '99', 'hello there', '2026-01-01T12:00:00.000Z', { member: { nick: 'Theory' } }),
          mk('m2', '1461518240147570814', 'stop it <@99>', '2026-01-01T12:01:00.000Z'),
        ],
      },
      { name: 'empty', messages: [] },
    ],
    { selfId: '99', selfName: 'theory' }
  );
  assert.match(text, /# general/);
  assert.match(text, /\[bot,you\]/, 'bot messages carry the you tag');
  assert.match(text, /@Theory/, 'mention target resolves through the bot member nick');
  assert.match(text, /u1461518240147570814 \(1461518240147570814\)/, 'human author lines carry name + id');
  assert.doesNotMatch(text, /# empty/);
  assert.equal(
    renderFrictionWindow([], { selfId: '99' }),
    '',
    'no channels renders an empty window'
  );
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
