// One run at a time of an async task that takes a flag. Calls made while a
// run is in flight share it; if any of them asked for the flag (a Retry
// during a background refresh), one more run with the flag follows, so the
// request is never dropped. An invalidation can also queue an ordinary run.
// If `cancelled()` says the owner has gone,
// then no further run starts, so a queued rerun never issues I/O after close.

/**
 * @param {(flag: boolean, current: () => boolean) => Promise<void>} task
 * @param {{cancelled?: () => boolean}} [options]
 * @returns {(flag?: boolean, invalidated?: boolean) => Promise<void>}
 */
export function coalesce(task, { cancelled = () => false } = {}) {
  let running = null;
  let wanted;
  let revision = 0;
  return function run(flag = false, invalidated = false) {
    if (cancelled()) return Promise.resolve();
    if (invalidated) revision++;
    if (running) {
      if (flag || invalidated) wanted = flag || wanted === true;
      return running;
    }
    running = (async () => {
      let next = flag;
      for (;;) {
        if (cancelled()) {
          wanted = undefined;
          break;
        }
        try {
          const started = revision;
          await task(next, () => started === revision && !cancelled());
        } catch (error) {
          if (wanted === undefined) throw error;
        }
        if (wanted === undefined) break;
        next = wanted;
        wanted = undefined;
      }
    })().finally(() => {
      running = null;
      const queued = wanted;
      wanted = undefined;
      if (queued !== undefined) return run(queued);
    });
    return running;
  };
}
