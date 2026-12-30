// Dreaming scheduler: runs memory consolidation every intervalHours since the last
// finished dream (persisted in dream_log, so restarts don't reset the clock).
// First dream happens a full interval after boot.
import { runDream } from '../memory/dream.js';

export function startDreamer({ config, log, store, llm, embedder = null }) {
  const d = config.dream;
  if (!d.enabled) return;

  let running = false;

  async function tick() {
    if (running) return;
    running = true;
    try {
      await runDream({ config, log, llm, store, embedder });
    } catch (err) {
      log.error({ err }, 'dream failed');
    } finally {
      running = false;
      schedule();
    }
  }

  function schedule() {
    const last = store.lastDream();
    const lastMs = last?.finished_at ? Date.parse(last.finished_at) : Date.now();
    const wait = Math.max(lastMs + d.intervalHours * 3_600_000 - Date.now(), 60_000);
    log.info({ nextDreamInHours: +(wait / 3_600_000).toFixed(2) }, 'dream scheduled');
    const t = setTimeout(tick, wait);
    t.unref?.();
  }

  schedule();
}
