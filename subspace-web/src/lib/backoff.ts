const firstMs = 1000;

/**
 * How long to wait before another attempt after `failures` others in a row:
 * twice as long each time, up to `longestMs`. Many people lose a server at
 * once, so the wait varies by a fifth and they do not all return together.
 */
export function backoffMs(
  failures: number,
  longestMs: number,
  random: () => number = Math.random,
) {
  const base = Math.min(longestMs, firstMs * 2 ** failures);

  return Math.round(base * (0.8 + random() * 0.4));
}
