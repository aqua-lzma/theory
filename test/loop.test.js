import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runToolLoop } from '../src/llm/loop.js';

const log = { debug() {}, warn() {}, info() {} };

function fakeLlm(responses) {
  const seen = [];
  return {
    seen,
    async chat({ messages }) {
      seen.push(messages);
      return { choices: [{ message: responses[seen.length - 1] }] };
    },
  };
}

const registry = new Map([['echo', { name: 'echo', handler: async () => ({ ok: true }) }]]);
const tools = [{ name: 'echo' }];

test('tool_calls on the tool-less final call are scratch, not posted', async () => {
  const llm = fakeLlm([
    { tool_calls: [{ id: '1', function: { name: 'echo', arguments: '{}' } }] },
    { content: 'must not post', tool_calls: [{ id: '2', function: { name: 'echo', arguments: '{}' } }] },
  ]);
  const { reply, trace } = await runToolLoop({
    llm, log, tools, registry, messages: [{ role: 'user', content: 'hi' }], trigger: 'proactive', maxIterations: 1,
  });
  assert.equal(reply, '');
  assert.ok(trace.some((t) => t.includes('final, discarded')));
});

test('mention nudge fires once, second silence stays silent', async () => {
  const llm = fakeLlm([{ content: '' }, { content: '' }]);
  const { reply, trace } = await runToolLoop({
    llm, log, tools, registry, messages: [], trigger: 'mention', maxIterations: 6,
  });
  assert.equal(reply, '');
  assert.equal(trace.filter((t) => t.includes('nudge')).length, 1);
});

test('normal tool flow returns the final text', async () => {
  const llm = fakeLlm([
    { tool_calls: [{ id: '1', function: { name: 'echo', arguments: '{"x":1}' } }] },
    { content: 'here is the answer' },
  ]);
  const { reply } = await runToolLoop({
    llm, log, tools, registry, messages: [{ role: 'user', content: 'hi' }], trigger: 'mention', maxIterations: 6,
  });
  assert.equal(reply, 'here is the answer');
});
