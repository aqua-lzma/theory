// In-process job queue: one generation at a time.
// Proactive jobs are dropped when busy (never queue up spontaneous chatter);
// mention jobs coalesce to a single pending job so a burst of @s yields one reply.
export function createQueue({ run, log }) {
  let busy = false;
  let pending = null;

  return function enqueue(job) {
    if (busy) {
      if (job.trigger === 'proactive') {
        log.info('queue busy — dropping proactive job');
        return;
      }
      if (pending) {
        log.info('queue busy — coalescing pending mention job');
        return;
      }
      pending = job;
      return;
    }

    busy = true;
    (async () => {
      try {
        await run(job);
      } catch (err) {
        log.error({ err }, 'generation failed');
      }
      while (pending) {
        const next = pending;
        pending = null;
        try {
          await run(next);
        } catch (err) {
          log.error({ err }, 'generation failed');
        }
      }
      busy = false;
    })();
  };
}
