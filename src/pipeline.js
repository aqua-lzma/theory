// The generation pipeline — one full cycle from trigger to (possibly) a sent message:
// transcript (last N messages) -> memory block -> system+user prompt -> tool loop -> send.
// Triggered by mentions (listen.js) and the proactive scheduler (triggers/proactive.js).
// Each generation gets a correlation id (`gen`); its header + tabbed trace (tool
// calls, scratch text, nudges) is logged so a whole trigger->reply cycle reads top
// to bottom in the log.
import { randomUUID } from 'node:crypto';
import { buildTranscript } from './discord/transcript.js';
import { sendPersonaMessage } from './discord/send.js';
import { assembleMemoryBlock } from './memory/assemble.js';
import { buildSystemPrompt, buildUserMessage } from './prompt.js';
import { runToolLoop } from './llm/loop.js';
import { buildRegistry } from './llm/tools/registry.js';

export function createPipeline({ config, log, llm, store, client, embedder = null, proactiveRef = null }) {
  return async function generate(job) {
    const { channel, trigger, triggerMessage, via = 'mention' } = job;
    const guild = channel.guild;
    const gen = randomUUID().slice(0, 8);

    const triggerNote =
      trigger === 'mention'
        ? `${via === 'reply' ? 'reply to bot' : '@mention'} by ${triggerMessage?.author?.username ?? 'someone'} (${triggerMessage?.author?.id ?? '?'}) -> reply to msg ${triggerMessage?.id ?? '?'} in #${channel.name}`
        : `proactive roll (${job.chancePct ?? '?'}% at ${job.messagesSince ?? '?'} msgs since last) in #${channel.name}`;
    log.info({ gen, trigger, via, channel: channel.id }, `gen ${gen} | trigger: ${triggerNote}`);

    // Typing starts the moment the loop is triggered and pulses every ~7.5s
    // (Discord's indicator expires after ~10s) until the reply is sent.
    const typing =
      config.send.typing && !config.dryRun && channel.isTextBased()
        ? setInterval(() => channel.sendTyping().catch(() => {}), 7500)
        : null;
    if (typing) channel.sendTyping().catch(() => {});

    try {
      return await runGeneration();
    } finally {
      if (typing) clearInterval(typing);
    }

    async function runGeneration() {
    const { text: transcript, ordered, authorIds, authorNames, names } = await buildTranscript({
      channel,
      limit: config.window.messageLimit,
      maxChars: config.window.maxMessageChars,
      selfId: client.user?.id,
      selfName: config.persona.name,
      // /flush-channel stamp: messages older than it are outside the context window
      afterMs: Date.parse(store.getChannelState(channel.id)?.context_cleared_at ?? '') || 0,
    });

    const memoryBlock = assembleMemoryBlock({
      store,
      config,
      channelId: channel.id,
      authorIds,
      authorNames,
      relatedRows: await relatedRowsFor({ triggerMessage, ordered }),
    });

    const registry = buildRegistry({
      client,
      config,
      log,
      llm,
      store,
      embedder,
      current: { channel, guild, trigger },
    });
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

    const { reply, trace } = await runToolLoop({
      llm,
      log,
      tools,
      registry,
      messages,
      trigger,
      maxIterations: config.tools.maxIterations,
    });

    if (trace.length) {
      log.info({ gen, steps: trace.length }, `gen ${gen} | loop:\n${trace.join('\n')}`);
    }

    if (!reply) {
      log.info({ gen }, `gen ${gen} | model chose silence — nothing posted`);
      return;
    }

    const sent = await sendPersonaMessage({
      channel,
      text: reply,
      triggerMessage,
      config,
      dryRun: config.dryRun,
      log,
      idNames: names,
    });
    if (sent) {
      store.touchChannelBot(channel.id);
      // The accrual restarts from an actual send — silence never resets it.
      proactiveRef?.current?.resetChannel(channel.id);
    }
    log.info({ gen, chars: reply.length }, `gen ${gen} | complete (${trace.length} loop steps)`);
    }

    // Relevance injection: embed the trigger text (or the tail of the window for
    // proactive triggers) and pull the most semantically relevant memories. The
    // assembler places them in leftover budget, presence-gated, after the
    // deterministic sections. Best-effort: any failure just means no Related.
    async function relatedRowsFor({ triggerMessage, ordered }) {
      if (!embedder?.enabled || !config.embedding.related) return [];
      try {
        const text = (triggerMessage?.content || ordered.slice(-3).map((msg) => msg.content).join(' '))
          .slice(0, 500);
        if (!text.trim()) return [];
        const qv = await embedder.queryVec(text);
        if (!qv) return [];
        const hits = store
          .vecSearch({ vec: qv, model: embedder.model, dims: embedder.dims, limit: config.embedding.related * 2 })
          .filter((h) => h.score >= config.embedding.minScore);
        if (!hits.length) return [];
        return store.listByIds(hits.map((h) => h.id));
      } catch (err) {
        log.warn({ err: err.message }, 'related-memory injection failed — skipping Related section');
        return [];
      }
    }
  };
}
