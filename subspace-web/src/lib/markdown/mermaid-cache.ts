import type { ThemeName } from "@/lib/theme.ts";

/** Maximum number of rendered diagram images retained in the session LRU cache. */
export const MERMAID_CACHE_LIMIT = 64;

/** Maximum combined character length of cached diagram data URLs and labels. */
export const MERMAID_CACHE_MAX_BYTES = 16 * 1024 * 1024;

/** Largest single diagram payload eligible for caching. */
const MERMAID_CACHE_MAX_ENTRY_BYTES = 4 * 1024 * 1024;

export interface DiagramLabels {
  readonly title: string;
  readonly description: string;
}

export interface DiagramImage extends DiagramLabels {
  readonly url: string;
}

interface CacheEntry {
  readonly image: DiagramImage;
  readonly size: number;
}

const svgCache = new Map<string, CacheEntry>();
const frameResetters = new Set<() => void>();
let cachedBytes = 0;
let cacheGeneration = 0;

function entrySize(image: DiagramImage) {
  return image.url.length + image.title.length + image.description.length;
}

export function mermaidCacheKey(source: string, theme: ThemeName) {
  return `${theme}\0${source}`;
}

export function getMermaidCacheGeneration() {
  return cacheGeneration;
}

export function getCachedDiagram(key: string): DiagramImage | undefined {
  const hit = svgCache.get(key);

  if (hit === undefined) return undefined;

  // Refresh recency for LRU ordering.
  svgCache.delete(key);
  svgCache.set(key, hit);

  return hit.image;
}

export function putCachedDiagram(
  key: string,
  image: DiagramImage,
  expectedGeneration = cacheGeneration,
) {
  if (expectedGeneration !== cacheGeneration) return;

  const size = entrySize(image);

  if (size > MERMAID_CACHE_MAX_ENTRY_BYTES) return;

  const existing = svgCache.get(key);

  if (existing !== undefined) {
    cachedBytes -= existing.size;
    svgCache.delete(key);
  }

  while (
    svgCache.size >= MERMAID_CACHE_LIMIT ||
    (svgCache.size > 0 && cachedBytes + size > MERMAID_CACHE_MAX_BYTES)
  ) {
    const oldestKey = svgCache.keys().next().value;

    if (oldestKey === undefined) break;

    const oldest = svgCache.get(oldestKey);

    if (oldest !== undefined) cachedBytes -= oldest.size;

    svgCache.delete(oldestKey);
  }

  svgCache.set(key, { image, size });
  cachedBytes += size;
}

/** Registers a teardown callback (e.g. aborting in-flight sandbox renders) for `clearMermaidCache`. */
export function registerMermaidReset(reset: () => void) {
  frameResetters.add(reset);
}

/**
 * Clears cached Mermaid SVG images, advances the cache generation so in-flight
 * renders cannot repopulate the cache, and aborts any active sandboxed iframe.
 */
export function clearMermaidCache() {
  cacheGeneration += 1;
  svgCache.clear();
  cachedBytes = 0;

  for (const reset of frameResetters) reset();
}
