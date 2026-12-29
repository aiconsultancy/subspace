import { notifyManager } from "@tanstack/react-query";

/**
 * Waits until the page was told of everything its reads did so far. Use it
 * inside `act`, to see the page while a read is held.
 */
export async function told() {
  const { promise, resolve } = Promise.withResolvers<undefined>();

  notifyManager.schedule(() => {
    resolve(undefined);
  });
  await promise;
}
