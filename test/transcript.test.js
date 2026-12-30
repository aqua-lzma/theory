import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildTranscript, formatTranscript } from '../src/discord/transcript.js';
import { chunkMessage, resolvePings } from '../src/discord/send.js';

function mkMsg(id, { authorId, name, content, bot = false, created = 0, replyTo = null, attachments = [] }) {
  return {
    id,
    author: { id: authorId, username: name, globalName: name, bot },
    member: null,
    content,
    createdTimestamp: created,
    reference: replyTo ? { messageId: replyTo } : null,
    attachments: new Map(attachments.map((a) => [a.id, a])),
    embeds: [],
  };
}

test('formats oldest-first with ids and mention resolution', () => {
  const t0 = new Date('2026-01-01T12:00:00').getTime();
  const msgs = [
    mkMsg('m1', { authorId: '1', name: 'alice', content: 'hello', created: t0 }),
    mkMsg('m2', { authorId: '2', name: 'bob', content: 'hi <@1>', created: t0 + 60_000 }),
  ];
  const lines = formatTranscript(msgs, { maxChars: 300 }).split('\n');
  assert.equal(lines.length, 2);
  assert.match(lines[0], /alice \(1\): hello/);
  assert.match(lines[1], /bob \(2\): hi @alice/);
});

test('marks bots, self, replies, attachments; truncates long content', () => {
  const t0 = new Date('2026-01-01T12:00:00').getTime();
  const msgs = [
    mkMsg('m1', {
      authorId: '1',
      name: 'alice',
      content: 'look at this',
      created: t0,
      attachments: [{ id: 'a1', name: 'cat.png' }],
    }),
    mkMsg('m2', { authorId: '99', name: 'SomeBot', content: 'beep', bot: true, created: t0 + 1000, replyTo: 'm1' }),
    mkMsg('m3', { authorId: '1', name: 'alice', content: 'x'.repeat(500), created: t0 + 2000 }),
  ];
  const lines = formatTranscript(msgs, { maxChars: 50, selfId: '99' }).split('\n');
  assert.match(lines[0], /\[attachment: cat\.png\]/);
  assert.match(lines[1], /SomeBot \(99\) \[bot,you\] ↪ replying to alice: beep/);
  assert.ok(lines[2].length <= 80);
  assert.match(lines[2], /…$/);
});

test('empty content renders a placeholder', () => {
  const msgs = [mkMsg('m1', { authorId: '1', name: 'alice', content: '' })];
  assert.match(formatTranscript(msgs, { maxChars: 50 }), /\(no text\)/);
});

test('mention targets render with their nickname, same as author lines', () => {
  const t0 = new Date('2026-01-01T12:00:00').getTime();
  const msg = {
    ...mkMsg('m1', { authorId: '1', name: 'alice', content: 'hi <@2>', created: t0 }),
    mentions: {
      users: new Map([['2', { id: '2', globalName: 'BobGlobal', username: 'bob99' }]]),
      members: new Map([['2', { displayName: 'BobNick' }]]),
    },
  };
  const lines = formatTranscript([msg], { maxChars: 300 }).split('\n');
  assert.match(lines[0], /hi @BobNick/);
  assert.doesNotMatch(lines[0], /BobGlobal|bob99/);

  // no member cached -> falls back to globalName/username
  const noMember = {
    ...mkMsg('m2', { authorId: '1', name: 'alice', content: 'hi <@2>', created: t0 }),
    mentions: { users: new Map([['2', { id: '2', globalName: 'BobGlobal', username: 'bob99' }]]) },
  };
  assert.match(formatTranscript([noMember], { maxChars: 300 }), /hi @BobGlobal/);
});

test('buildTranscript returns the full names map, including mention-only users', async () => {
  const t0 = new Date('2026-01-01T12:00:00').getTime();
  const spoke = mkMsg('m1', { authorId: '1', name: 'alice', content: 'hi <@2>', created: t0 });
  const mentioned = { ...spoke, mentions: { users: new Map([['2', { id: '2', globalName: 'Bob', username: 'b' }]]) } };
  const channel = { messages: { fetch: async () => new Map([['m1', mentioned]]) } };

  const { text, authorIds, authorNames, names } = await buildTranscript({
    channel,
    limit: 10,
    maxChars: 300,
    selfId: '9',
    selfName: 'theory',
  });

  assert.match(text, /@Bob/);
  assert.equal(names.get('9'), 'theory');
  assert.equal(names.get('1'), 'alice');
  assert.equal(names.get('2'), 'Bob');
  assert.ok(names.has('2') && !authorIds.includes('2'), 'mention-only user is pingable but not an author');
  assert.equal(authorNames.get('1'), 'alice');
});

test('chunkMessage keeps every paragraph and respects the limit', () => {
  const text = Array.from({ length: 30 }, (_, i) => `para ${i} — ${'x'.repeat(40)}`).join('\n');
  const chunks = chunkMessage(text, 100);
  assert.ok(chunks.length > 1);
  for (const c of chunks) assert.ok(c.length <= 100);
  assert.equal(chunks.join('\n'), text);
});

test('chunkMessage hard-splits huge paragraphs', () => {
  const chunks = chunkMessage('y'.repeat(250), 100);
  assert.deepEqual(chunks.map((c) => c.length), [100, 100, 50]);
});

test('chunkMessage returns single chunk for short text', () => {
  assert.deepEqual(chunkMessage('short', 100), ['short']);
});

test('resolvePings converts @Name to real mentions, longest first', () => {
  const names = new Map([
    ['111', 'alice'],
    ['222', "alice's ashes"],
    ['333', 'Kate'],
    ['444', 'everyone'],
  ]);
  assert.equal(
    resolvePings('hey @Kate and @alice, cc @ALICE, ping @alice\'s ashes please @everyone', names),
    'hey <@333> and <@111>, cc <@111>, ping <@222> please @everyone'
  );
  assert.equal(resolvePings('no names @unknown', names), 'no names @unknown');
});
