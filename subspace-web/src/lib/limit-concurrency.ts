/** Runs the tasks it is given in order, at most `limit` at a time. */
export function limitConcurrency(limit: number) {
  const waiting: (() => void)[] = [];
  let running = 0;

  return async <Result>(task: () => Promise<Result>) => {
    if (running === limit) {
      const { promise, resolve } = Promise.withResolvers<undefined>();

      waiting.push(() => {
        resolve(undefined);
      });
      await promise;
    } else running += 1;

    try {
      return await task();
    } finally {
      const next = waiting.shift();

      if (next) next();
      else running -= 1;
    }
  };
}
