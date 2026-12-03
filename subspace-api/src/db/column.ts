/** Preserve the concrete type of a table or column selected from a generic native schema. */
export function column<T, K extends keyof T>(table: T, key: K): T[K] {
  return table[key];
}
