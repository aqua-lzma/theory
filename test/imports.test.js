// Smoke test: every module must import cleanly (catches syntax/import errors without
// starting the bot). index.js is excluded — importing it would run main().
import { test } from 'node:test';

test('all modules import cleanly', async () => {
  await import('../src/config.js');
  await import('../src/logger.js');
  await import('../src/db.js');
  await import('../src/queue.js');
  await import('../src/prompt.js');
  await import('../src/pipeline.js');
  await import('../src/memory/store.js');
  await import('../src/memory/assemble.js');
  await import('../src/memory/dream.js');
  await import('../src/memory/embed.js');
  await import('../src/llm/client.js');
  await import('../src/llm/loop.js');
  await import('../src/llm/tools/registry.js');
  await import('../src/llm/tools/discord.js');
  await import('../src/llm/tools/memory.js');
  await import('../src/discord/client.js');
  await import('../src/discord/listen.js');
  await import('../src/discord/transcript.js');
  await import('../src/discord/send.js');
  await import('../src/triggers/proactive.js');
  await import('../src/triggers/dream.js');
});
