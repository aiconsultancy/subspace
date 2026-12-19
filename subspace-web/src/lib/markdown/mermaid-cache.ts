import type { ThemeName } from "@/lib/theme.ts";

/** Maximum number of rendered diagram images retained in the session LRU cache. */
export const MERMAID_CACHE_LIMIT = 64;

export interface DiagramLabels {
  readonly title: string;
  readonly description: string;
}

export interface DiagramImage extends DiagramLabels {
  readonly url: string;
}

const svgCache = new Map<string, DiagramImage>();
const frameResetters = new Set<() => void>();

export function mermaidCacheKey(source: string, theme: ThemeName) {
  return `${theme}\0${source}`;
}

export function getCachedDiagram(key: string): DiagramImage | undefined {
  const hit = svgCache.get(key);

  if (hit === undefined) return undefined;

  // Refresh recency for LRU ordering.
  svgCache.delete(key);
  svgCache.set(key, hit);

  return hit;
}

export function putCachedDiagram(key: string, image: DiagramImage) {
  if (svgCache.has(key)) {
    svgCache.delete(key);
  } else if (svgCache.size >= MERMAID_CACHE_LIMIT) {
    const oldest = svgCache.keys().next().value;

    if (oldest !== undefined) svgCache.delete(oldest);
  }

  svgCache.set(key, image);
}

/** Registers a teardown callback (e.g. destroying the warm sandbox iframe) for `clearMermaidCache`. */
export function registerMermaidReset(reset: () => void) {
  frameResetters.add(reset);
}

/**
 * Clears cached Mermaid SVG images and tears down any warm sandboxed iframe.
 * Registered with `accessResets` so tenant-scoped diagrams never persist
 * across access changes or sign-out.
 */
export function clearMermaidCache() {
  svgCache.clear();

  for (const reset of frameResetters) reset();
}
