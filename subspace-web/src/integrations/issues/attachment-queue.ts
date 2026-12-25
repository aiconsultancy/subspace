const maxTransfers = 2;

/** Issue and project files share two transfer slots for the whole session. */
export function createAttachmentQueue() {
  const waiting = new Map<number, (signal: AbortSignal) => Promise<void>>();
  const active = new Map<number, AbortController>();

  async function startNext() {
    if (active.size >= maxTransfers) return;

    const next = waiting.entries().next();

    if (next.done) return;

    const [id, send] = next.value;
    const controller = new AbortController();
    waiting.delete(id);
    active.set(id, controller);

    try {
      await send(controller.signal);
    } finally {
      active.delete(id);
      void startNext();
    }
  }

  return {
    add(id: number, send: (signal: AbortSignal) => Promise<void>) {
      waiting.set(id, send);
      void startNext();
    },
    cancel(id: number) {
      waiting.delete(id);
      active.get(id)?.abort();
    },
    clear() {
      waiting.clear();

      for (const controller of active.values()) controller.abort();
    },
  };
}
