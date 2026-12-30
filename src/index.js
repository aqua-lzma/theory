// Entry point: config -> db -> llm -> login -> pipeline -> queue -> discord
// listeners -> schedulers. Schedulers start after login so they always hold the
// live client.
import 'dotenv/config';
import { loadConfig } from './config.js';
import { createLogger } from './logger.js';
import { openDb } from './db.js';
import { makeStore } from './memory/store.js';
import { createLlm } from './llm/client.js';
import { createEmbedder } from './memory/embed.js';
import { createPipeline } from './pipeline.js';
import { createQueue } from './queue.js';
import { createClient } from './discord/client.js';
import { attachListeners } from './discord/listen.js';
import { registerCommands, attachCommandHandler } from './discord/commands.js';
import { createProactive } from './triggers/proactive.js';
import { startDreamer } from './triggers/dream.js';

async function main() {
  const config = loadConfig();
  const log = createLogger(config.logLevel);

  // Safety nets: a stray rejection is logged (systemd keeps us alive), an uncaught
  // exception exits so systemd restarts the service cleanly.
  process.on('unhandledRejection', (reason) => log.error({ err: reason }, 'unhandled rejection'));
  process.on('uncaughtException', (err) => {
    log.error({ err }, 'uncaught exception — exiting for restart');
    process.exit(1);
  });

  if (!config.openrouterKey) {
    log.error('OPENROUTER_API_KEY is not set — copy .env.example to .env and fill it in');
    process.exit(1);
  }
  if (!config.discordToken) {
    log.error('DISCORD_TOKEN is not set — copy .env.example to .env and fill it in');
    process.exit(1);
  }

  const db = openDb(config.databasePath);
  const store = makeStore(db);
  const llm = createLlm({ config, store, log });
  const embedder = createEmbedder({ config, store, llm, log });

  const client = createClient({ config, log });
  try {
    await client.login(config.discordToken);
  } catch (err) {
    if (/disallowed intents/i.test(String(err))) {
      log.error(
        'Discord rejected the intents. Open the Developer Portal → your app → Bot → ' +
          'Privileged Gateway Intents and enable the Message Content Intent.'
      );
    }
    throw err;
  }

  // Slash commands: clears any commands registered by the predecessor bot on this
  // application, installs /flush-channel, and handles interactions.
  await registerCommands({ client, config, log });
  attachCommandHandler({ client, config, log, store });

  // The proactive trigger needs the queue, the pipeline needs the proactive
  // reset hook — broken with a late-bound ref (set right after the queue exists).
  const proactiveRef = { current: null };
  const pipeline = createPipeline({ config, log, llm, store, client, embedder, proactiveRef });
  const enqueue = createQueue({ run: pipeline, log });
  const proactive = createProactive({ config, log, store, enqueue });
  proactiveRef.current = proactive;
  attachListeners({ client, config, log, store, enqueue, proactive });
  startDreamer({ config, log, client, store, llm, embedder });

  if (config.dryRun) log.warn('DRY_RUN is on — outgoing messages will be logged, not sent');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
