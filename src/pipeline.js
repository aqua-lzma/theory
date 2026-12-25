// The generation pipeline — one full cycle from trigger to (possibly) a sent message:
// transcript (last N messages) -> memory block -> system+user prompt -> tool loop -> send.
// Triggered by mentions (listen.js) and the proactive scheduler (triggers/proactive.js).
import { buildTranscript } from './discord/transcript.js';
import { sendPersonaMessage } from './discord/send.js';
import { assembleMemoryBlock } from './memory/assemble.js';
import { buildSystemPrompt, buildUserMessage } from './prompt.js';
import { runToolLoop } from './llm/loop.js';
import { buildRegistry } from './llm/tools/registry.js';

export function createPipeline({ config, log, llm, store, client }) {
  return async function generate(job) {
    const { channel, trigger, triggerMessage } = job;
    const guild = channel.guild;
    log.info({ trigger, channel: channel.id }, 'generation started');

    const { text: transcript, ordered, authorIds, authorNames } = await buildTranscript({
      channel,
      limit: config.window.messageLimit,
      maxChars: config.window.maxMessageChars,
      selfId: client.user?.id,
      selfName: config.persona.name,
    });

    const memoryBlock = assembleMemoryBlock({
      store,
      config,
      channelId: channel.id,
      authorIds,
      authorNames,
    });

    const registry = buildRegistry({ client, config, log, llm, store, current: { channel, guild, trigger } });
    const tools = [...registry.values()].map(({ name, description, parameters }) => ({
      name,
      description,
      parameters,
    }));

    const messages = [
      { role: 'system', content: buildSystemPrompt({ config, guild, channel, memoryBlock }) },
      {
        role: 'user',
        content: buildUserMessage({
          trigger,
          transcript,
          channelName: channel.name,
          messageCount: ordered.length,
          mentionerName: triggerMessage ? authorNames.get(triggerMessage.author.id) : null,
        }),
      },
    ];

    const reply = await runToolLoop({
      llm,
      log,
      tools,
      registry,
      messages,
      trigger,
      maxIterations: config.tools.maxIterations,
    });

    if (!reply) {
      log.info({ trigger }, 'model chose to stay silent');
      return;
    }

    const sent = await sendPersonaMessage({
      channel,
      text: reply,
      triggerMessage,
      config,
      dryRun: config.dryRun,
      log,
      idNames: authorNames,
    });
    if (sent) store.touchChannelBot(channel.id);
    log.info({ trigger, chars: reply.length }, 'generation complete');
  };
}
