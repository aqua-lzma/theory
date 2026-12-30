// One-off: run a dream immediately against the memory store and print the stats.
// No gateway connection needed (REST reads for the world diff + friction window).
// Usage: npm run dream
import 'dotenv/config';
import { loadConfig } from '../src/config.js';
import { createLogger } from '../src/logger.js';
import { openDb } from '../src/db.js';
import { makeStore } from '../src/memory/store.js';
import { createLlm } from '../src/llm/client.js';
import { createEmbedder } from '../src/memory/embed.js';
import { runDream } from '../src/memory/dream.js';

const log = createLogger(process.env.LOG_LEVEL || 'info');
const config = loadConfig();
const store = makeStore(openDb(config.databasePath));
const llm = createLlm({ config, store, log });
const embedder = createEmbedder({ config, store, llm, log });

const stats = await runDream({ config, log, llm, store, embedder });
console.log(JSON.stringify(stats, null, 2));
