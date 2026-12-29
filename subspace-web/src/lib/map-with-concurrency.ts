/** Maximum simultaneous reply-thread requests in flight per issue or document. */
export const MAX_THREAD_REPLY_CONCURRENCY = 4;

/**
 * Maps the items in order, at most `limit` at a time. The first failure
 * aborts the signal of the others and is thrown.
 */
export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  mapper: (item: T, signal: AbortSignal) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];

  const results: R[] = Array.from({ length: items.length });
  const controller = new AbortController();

  const state: { nextIndex: number; failure: { error: unknown } | null } = {
    nextIndex: 0,
    failure: null,
  };

  async function worker(): Promise<void> {
    if (state.failure !== null) return;

    const current = state.nextIndex;

    if (current >= items.length) return;

    state.nextIndex += 1;

    const item = items[current];

    if (item !== undefined) {
      try {
        results[current] = await mapper(item, controller.signal);
      } catch (error) {
        state.failure ??= { error };
        controller.abort();

        return;
      }
    }

    await worker();
  }

  const workers = Math.min(limit, items.length);

  await Promise.all(Array.from({ length: workers }, async () => worker()));

  if (state.failure !== null) throw state.failure.error;

  return results;
}
