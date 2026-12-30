// One-off: (re)embed every embeddable memory — rows missing a vector or whose
// content changed after its vector was written. Run while the bot is down.
// Excludes [ref:*] reference rows (their length is deliberate, not bloat).
// Usage: npm run backfill
import 'dotenv/config';
import { loadConfig } from '../src/config.js';
import { createLogger } from '../src/logger.js';
import { openDb } from '../src/db.js';
import { makeStore } from '../src/memory/store.js';
import { createLlm } from '../src/llm/client.js';
import { createEmbedder } from '../src/memory/embed.js';

const log = createLogger(process.env.LOG_LEVEL || 'info');
const config = loadConfig();
const store = makeStore(openDb(config.databasePath));
const llm = createLlm({ config, store, log });
const embedder = createEmbedder({ config, store, llm, log });

if (!embedder.enabled) {
  console.error('embedding.enabled is false — nothing to do');
  process.exit(1);
}

const rows = store.listEmbeddable();
const stale = rows.filter((r) => {
  const v = store.getVec(r.id);
  return !v || v.model !== embedder.model || v.dims !== embedder.dims || v.updated_at < r.updated_at;
});
console.log(`embeddable rows: ${rows.length}, stale/missing: ${stale.length}`);

if (!stale.length) {
  console.log('all vectors fresh — nothing to do');
  process.exit(0);
}

const items = stale.map((r) => ({ id: r.id, content: r.content }));
const res = await embedder.syncBatch(items);
console.log(`embedded ${res.synced}, failed ${res.failed}`);
console.log(`vectors now: ${store.vecCount()}`);
