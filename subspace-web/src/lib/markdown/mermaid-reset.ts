const resetters = new Set<() => void>();

/** Register a synchronous reset when the diagram cache or renderer is loaded. */
export function registerMermaidReset(reset: () => void) {
  resetters.add(reset);
}

/** Reset the loaded cache and abort rendering when record access changes. */
export function clearMermaidCache() {
  for (const reset of resetters) reset();
}
