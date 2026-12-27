/**
 * The messages being written, by where they would go. They stay while the
 * person moves between pages, in memory only, and end with the session.
 */
export function createChatDrafts() {
  const drafts = new Map<string, string>();
  const listeners = new Set<() => void>();

  const notify = () => {
    for (const listener of listeners) listener();
  };

  return {
    get: (key: string) => drafts.get(key) ?? "",
    set: (key: string, text: string) => {
      if (text === "") drafts.delete(key);
      else drafts.set(key, text);

      notify();
    },
    clear: () => {
      drafts.clear();
      notify();
    },
    subscribe: (listener: () => void) => {
      listeners.add(listener);

      return () => {
        listeners.delete(listener);
      };
    },
  };
}
