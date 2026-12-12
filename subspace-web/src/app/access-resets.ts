/**
 * Callbacks that forget data held under the person's old access, such as
 * a cache of downloaded files. They run on sign-out, when the session
 * expires, and on every access change, before anything is fetched again.
 * The same shape serves the session resets, which skip access changes.
 */
export interface AccessResets {
  /** Changes whenever the registered data is forgotten. */
  readonly generation: number;
  /** Adds a callback; the returned function removes it. */
  readonly register: (reset: () => void) => () => void;
  /** Runs every callback. One that throws does not stop the others. */
  readonly run: () => void;
}

export function createAccessResets(): AccessResets {
  const resets = new Set<() => void>();
  let generation = 0;

  return {
    get generation() {
      return generation;
    },
    register: (reset) => {
      resets.add(reset);

      return () => {
        resets.delete(reset);
      };
    },
    run: () => {
      generation += 1;

      for (const reset of resets) {
        try {
          reset();
        } catch (error) {
          console.error("An access reset failed.", error);
        }
      }
    },
  };
}
