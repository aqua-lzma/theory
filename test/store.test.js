import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.js';
import { makeStore } from '../src/memory/store.js';

function freshStore() {
  return makeStore(openDb(':memory:'));
}

test('memory write, get, update, delete', () => {
  const store = freshStore();
  const id = store.writeMemory({ scope: 'user', user_id: '111', content: 'likes rust', kind: 'preference' });
  assert.equal(store.getMemory(id).content, 'likes rust');

  store.updateMemory(id, { content: 'loves rust, hates cmake' });
  assert.equal(store.getMemory(id).content, 'loves rust, hates cmake');

  assert.equal(store.deleteMemory(id), true);
  assert.equal(store.getMemory(id), undefined);
  assert.equal(store.deleteMemory(id), false);
});

test('memory scope validation', () => {
  const store = freshStore();
  assert.throws(() => store.writeMemory({ scope: 'user', content: 'x' }), /user_id/);
  assert.throws(() => store.writeMemory({ scope: 'channel', content: 'x' }), /channel_id/);
  assert.throws(() => store.writeMemory({ scope: 'nope', content: 'x' }), /scope/);
  assert.throws(() => store.writeMemory({ scope: 'guild', content: '   ' }), /empty/);
});

test('search requires all words and records hits', () => {
  const store = freshStore();
  const a = store.writeMemory({ scope: 'user', user_id: '1', content: 'plays bass guitar' });
  store.writeMemory({ scope: 'user', user_id: '2', content: 'plays chess' });

  const hits = store.searchMemories({ query: 'bass guitar' });
  assert.equal(hits.length, 1);
  assert.equal(hits[0].id, a);
  assert.ok(store.getMemory(a).last_hit_at);

  assert.equal(store.searchMemories({ query: 'trombone' }).length, 0);
  assert.throws(() => store.searchMemories({ query: '   ' }), /query/);
});

test('listMemories filters by scope and owner', () => {
  const store = freshStore();
  store.writeMemory({ scope: 'guild', content: 'founded in 2019' });
  store.writeMemory({ scope: 'channel', channel_id: '55', content: 'memes on friday' });
  store.writeMemory({ scope: 'user', user_id: '7', content: 'night owl' });

  assert.equal(store.listMemories({}).length, 3);
  assert.equal(store.listMemories({ scope: 'guild' }).length, 1);
  assert.equal(store.listMemories({ scope: 'user', user_id: '7' }).length, 1);
  assert.equal(store.listMemories({ scope: 'user', user_id: '8' }).length, 0);
});

test('topForUsers groups memories per user with per-user limits', () => {
  const store = freshStore();
  store.writeMemory({ scope: 'user', user_id: '1', content: 'a1' });
  store.writeMemory({ scope: 'user', user_id: '1', content: 'a2' });
  store.writeMemory({ scope: 'user', user_id: '2', content: 'b1' });

  const grouped = store.topForUsers(['1', '2'], 1);
  assert.equal(grouped['1'].length, 1);
  assert.equal(grouped['2'].length, 1);
});

test('guild and channel tops', () => {
  const store = freshStore();
  store.writeMemory({ scope: 'guild', content: 'founded in 2019' });
  store.writeMemory({ scope: 'channel', channel_id: '55', content: 'memes on friday' });

  assert.equal(store.guildTop(5).length, 1);
  assert.equal(store.channelTop('55', 5).length, 1);
  assert.equal(store.channelTop('56', 5).length, 0);
});

test('decay fades and eventually deletes; pinned survives', () => {
  const store = freshStore();
  const id = store.writeMemory({ scope: 'guild', content: 'old thing' });
  const pin = store.writeMemory({ scope: 'guild', content: 'important', pinned: true });

  store.decayMemory(id); // 1.0 -> 0.6
  store.decayMemory(id); // -> 0.36
  assert.ok(store.getMemory(id));
  store.decayMemory(id); // -> 0.216
  assert.ok(store.getMemory(id));
  store.decayMemory(id); // -> 0.13 < 0.2 -> deleted
  assert.equal(store.getMemory(id), undefined);

  for (let i = 0; i < 10; i++) store.decayMemory(pin);
  assert.ok(store.getMemory(pin), 'pinned memories must survive decay');
});

test('multi-user tags: attach, cascade, merge-union', () => {
  const store = freshStore();
  const A = '111111111111111111';
  const B = '222222222222222222';
  const C = '999999999999999999';
  const id = store.writeMemory({ scope: 'guild', content: 'alice and kate run the bot lab', user_ids: [A, B] });
  assert.deepEqual(store.getMemory(id).users.sort(), [A, B]);

  const plain = store.writeMemory({ scope: 'guild', content: 'untagged lore' });
  assert.deepEqual(store.getMemory(plain).users, []);

  // setMemoryUsers replaces the tag set
  store.setMemoryUsers(id, [A, C]);
  assert.deepEqual(store.getMemory(id).users.sort(), [A, C]);

  // merge unions tags into the survivor before cascade delete
  const a = store.writeMemory({ scope: 'guild', content: 'a', user_ids: ['111111111111111112'] });
  const b = store.writeMemory({ scope: 'guild', content: 'b', user_ids: ['222222222222222223', '333333333333333333'] });
  store.mergeMemoryUsers(a, [b]);
  assert.deepEqual(store.getMemory(a).users.sort(), ['111111111111111112', '222222222222222223', '333333333333333333']);
  store.deleteMemory(b);
  assert.deepEqual(store.getMemory(a).users.sort(), ['111111111111111112', '222222222222222223', '333333333333333333']);

  // invalid tags are dropped silently
  const weird = store.writeMemory({ scope: 'guild', content: 'w', user_ids: ['nope', '123'] });
  assert.deepEqual(store.getMemory(weird).users, []);
});

test('identity links: linkUsers retags retroactively and expandUserIds matches the person', () => {
  const store = freshStore();
  const MAIN = '111111111111111111';
  const ALT = '222222222222222222';
  const STRANGER = '333333333333333333';

  store.writeMemory({ scope: 'guild', content: 'main-tagged fact', user_ids: [MAIN] });
  store.writeMemory({ scope: 'guild', content: 'alt-tagged fact', user_ids: [ALT] });

  const res = store.linkUsers(MAIN, [ALT, 'nope', MAIN]);
  assert.equal(res.linked, 1);

  // retro mass retag: memories tagged MAIN gained ALT and vice versa
  const rows = store.listMemories({ scope: 'guild' });
  const mainRow = rows.find((r) => r.content === 'main-tagged fact');
  const altRow = rows.find((r) => r.content === 'alt-tagged fact');
  assert.deepEqual(mainRow.users.sort(), [MAIN, ALT]);
  assert.deepEqual(altRow.users.sort(), [ALT, MAIN].sort());

  // presence gating now matches the person via either id
  const grouped = store.expandUserIds([STRANGER]);
  assert.deepEqual(grouped, [STRANGER]);
  const expanded = store.expandUserIds([ALT]);
  assert.ok(expanded.includes(MAIN) && expanded.includes(ALT));

  // duplicate link is idempotent
  store.linkUsers(MAIN, [ALT]);
  assert.deepEqual(store.getMemory(mainRow.id).users.sort(), [MAIN, ALT]);
});

test('tag rows carry id, username and nickname from the directory; renames sweep', () => {
  const store = freshStore();
  store.upsertUser({ user_id: '420000000000000000', username: 'dirtphobic', display_name: 'Katy', avatar_url: null });
  const id = store.writeMemory({ scope: 'guild', content: 'katy fact', user_ids: ['420000000000000000'] });
  const row = store.getMemory(id);
  assert.deepEqual(row.users, ['420000000000000000']);
  assert.deepEqual(row.user_tags, [{ id: '420000000000000000', username: 'dirtphobic', nickname: 'Katy' }]);

  // rename sweep: mechanical username/nickname refresh on every tagged memory
  store.syncMemberTags([{ id: '420000000000000000', username: 'dirtphobic', display_name: 'Katy2', bot: false }]);
  const after = store.getMemory(id);
  assert.equal(after.user_tags[0].nickname, 'Katy2');
  assert.equal(after.user_tags[0].username, 'dirtphobic');
});

test('/flush-channel backing: clearChannelData wipes channel memories, stamps the context cut', () => {
  const store = freshStore();
  store.writeMemory({ scope: 'channel', channel_id: '55', content: 'storyline bit' });
  store.writeMemory({ scope: 'channel', channel_id: '55', content: 'another bit' });
  store.writeMemory({ scope: 'guild', content: 'untouched lore' });
  store.touchChannelHuman('55');
  store.touchChannelBot('55');

  const cleared = store.clearChannelData('55');
  assert.equal(cleared.memories, 2);
  assert.equal(store.channelTop('55', 10).length, 0);
  const state = store.getChannelState('55');
  assert.ok(state.context_cleared_at, 'flush stamp must be set');
  assert.equal(state.last_human_message_at, null, 'activity markers reset');
  assert.equal(store.guildTop(10).length, 1, 'guild memories untouched');
});

test('search and list results carry user tags', () => {
  const store = freshStore();
  store.writeMemory({ scope: 'guild', content: 'plays bass at dawn', user_ids: ['420000000000000000'] });
  const hits = store.searchMemories({ query: 'bass dawn' });
  assert.deepEqual(hits[0].users, ['420000000000000000']);
  const listed = store.listMemories({ scope: 'guild' });
  assert.deepEqual(listed[0].users, ['420000000000000000']);
});

test('user upsert updates profile fields and timestamps', () => {
  const store = freshStore();
  store.upsertUser({ user_id: '5', username: 'sam', display_name: 'Sam', avatar_url: 'u1' });
  const first = store.getUser('5');
  store.upsertUser({ user_id: '5', username: 'sam', display_name: 'Sambino', avatar_url: 'u2' });
  const second = store.getUser('5');
  assert.equal(second.display_name, 'Sambino');
  assert.equal(second.avatar_url, 'u2');
  assert.equal(first.first_seen, second.first_seen);
});

test('stats counts memories per scope', () => {
  const store = freshStore();
  store.writeMemory({ scope: 'guild', content: 'lore' });
  store.writeMemory({ scope: 'guild', content: 'more lore' });
  store.writeMemory({ scope: 'channel', channel_id: '55', content: 'storyline' });
  store.writeMemory({ scope: 'user', user_id: '7', content: 'night owl' });

  assert.deepEqual(store.stats(), { total: 4, guild: 2, channel: 1, user: 1 });

  store.deleteMemory(store.listMemories({ scope: 'guild' })[0].id);
  assert.equal(store.stats().total, 3);
  assert.equal(store.stats().guild, 1);
});

test('channel state touch + dream log roundtrip', () => {
  const store = freshStore();
  store.touchChannelHuman('42');
  store.touchChannelBot('42');
  const state = store.getChannelState('42');
  assert.ok(state.last_human_message_at);
  assert.ok(state.last_bot_message_at);

  const id = store.startDream();
  store.finishDream(id, { merge: 1 });
  const last = store.lastDream();
  assert.equal(last.id, id);
  assert.deepEqual(JSON.parse(last.stats_json), { merge: 1 });
});
