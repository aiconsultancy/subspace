import { isRecord } from "./is-record.ts";
import { readStored, writeStored } from "./storage.ts";

const storageKey = "subspace.search.recent";

export type SearchKind = "issue" | "decision" | "project";

export interface SearchPick {
  readonly kind: SearchKind;
  readonly key: string;
  readonly title: string;
  readonly projectKey: string;
}

function isPick(value: unknown): value is SearchPick {
  if (!isRecord(value)) return false;

  const { kind, key, title, projectKey } = value;

  return (
    (kind === "issue" || kind === "decision" || kind === "project") &&
    typeof key === "string" &&
    typeof title === "string" &&
    typeof projectKey === "string"
  );
}

export function recentSearches(user: string): SearchPick[] {
  try {
    const value: unknown = JSON.parse(
      readStored("local", storageKey) ?? "null",
    );

    return isRecord(value) &&
      value["user"] === user &&
      Array.isArray(value["items"])
      ? value["items"].filter(isPick).slice(0, 5)
      : [];
  } catch {
    return [];
  }
}

export function rememberSearch(user: string, pick: SearchPick) {
  const items = recentSearches(user).filter(
    (item) => item.key !== pick.key || item.kind !== pick.kind,
  );

  writeStored(
    "local",
    storageKey,
    JSON.stringify({ user, items: [pick, ...items].slice(0, 5) }),
  );
}

export function clearRecentSearches() {
  writeStored("local", storageKey, null);
}
