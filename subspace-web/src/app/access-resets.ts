export interface SessionScope {
  /** True until the next reset. */
  readonly current: boolean;
}

/**
 * Callbacks that forget data held under the person's old access, such as
 * a cache of downloaded files. They run on sign-out, when the session
 * expires, and on every access change, before anything is fetched again.
 * The same shape serves the session resets, which skip access changes.
 */
export interface AccessResets {
  /** Captures the scope of work that may outlast a reset. */
  readonly scope: () => SessionScope;
  /** Adds a callback; the returned function removes it. */
  readonly register: (reset: () => void) => () => void;
  /** Runs every callback. One that throws does not stop the others. */
  readonly run: () => void;
}

export function createAccessResets(): AccessResets {
  const resets = new Set<() => void>();
  let marker = {};

  return {
    scope: () => {
      const captured = marker;

      return {
        get current() {
          return captured === marker;
        },
      };
    },
    register: (reset) => {
      resets.add(reset);

      return () => {
        resets.delete(reset);
      };
    },
    run: () => {
      marker = {};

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
