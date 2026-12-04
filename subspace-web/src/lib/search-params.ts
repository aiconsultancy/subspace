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
