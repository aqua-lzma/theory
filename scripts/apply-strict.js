// Applies the strict-cull verdicts from the opencode run auditors
// (data/strict-out-*.jsonl): verdict "drop" deletes the memory, "keep" does nothing.
// Usage (on the deploy host): node scripts/apply-strict.js [files...]
import 'dotenv/config';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { loadConfig } from '../src/config.js';
import { createLogger } from '../src/logger.js';
import { openDb } from '../src/db.js';
import { makeStore } from '../src/memory/store.js';

const log = createLogger(process.env.LOG_LEVEL || 'info');
const config = loadConfig();
const store = makeStore(openDb(config.databasePath));

const dataDir = path.join(config.rootDir, 'data');
const files = process.argv.slice(2).length
  ? process.argv.slice(2)
  : ['strict-out-1.jsonl', 'strict-out-2.jsonl'].map((f) => path.join(dataDir, f));

let keep = 0;
let dropped = 0;
let missing = 0;
for (const file of files) {
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    const c = JSON.parse(line);
    if (c.verdict === 'drop') {
      if (store.deleteMemory(Number(c.id))) dropped++;
      else missing++;
    } else if (c.verdict === 'keep') {
      keep++;
    } else {
      log.warn({ id: c.id, verdict: c.verdict }, 'unknown verdict');
    }
  }
}
log.info({ keep, dropped, missing }, 'strict cull applied');
console.log(JSON.stringify({ keep, dropped, missing }, null, 2));
process.exit(0);
