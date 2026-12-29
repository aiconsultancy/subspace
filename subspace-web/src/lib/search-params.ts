/**
 * Small readers for URL search values. The router hands `validateSearch` the
 * parsed query; these keep only the values a page understands and drop the
 * rest, so a hand-edited URL never reaches a page as the wrong type.
 */

export function readString(value: unknown): string | undefined {
  if (typeof value === "string") {
    const trimmed = value.trim();

    if (trimmed !== "") return trimmed;
  } else if (typeof value === "number" && Number.isFinite(value)) {
    return String(value);
  }

  return;
}

export function readBoolean(value: unknown): boolean | undefined {
  if (value === true || value === "true") return true;

  if (value === false || value === "false") return false;

  return;
}

/** A project tab gets its project from the path, never a conflicting list filter. */
export function projectTabSearch<
  T extends { readonly project?: string | undefined },
>(read: (search: Record<string, unknown>) => T) {
  return (
    search: Record<string, unknown>,
  ): Omit<T, "project"> & { readonly project?: undefined } => ({
    ...read(search),
    project: undefined,
  });
}
