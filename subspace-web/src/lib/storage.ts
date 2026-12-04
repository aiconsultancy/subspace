/**
 * `localStorage` and `sessionStorage` for values the app can do without.
 * Browsers can refuse storage (private modes, blocked site data, a full
 * quota); then reads find nothing and writes report that they failed, so
 * the app carries on within the page.
 */

/** `local` lasts across visits; `session` lasts for this tab. */
export type StorageArea = "local" | "session";

function storageOf(area: StorageArea) {
  return area === "local" ? globalThis.localStorage : globalThis.sessionStorage;
}

/** The stored value, or null when there is none or storage is refused. */
export function readStored(area: StorageArea, key: string): string | null {
  try {
    return storageOf(area).getItem(key);
  } catch {
    return null;
  }
}

/** Stores `value`, or removes the key for null. False when storage refused it. */
export function writeStored(
  area: StorageArea,
  key: string,
  value: string | null,
): boolean {
  try {
    if (value === null) storageOf(area).removeItem(key);
    else storageOf(area).setItem(key, value);

    return true;
  } catch {
    return false;
  }
}
