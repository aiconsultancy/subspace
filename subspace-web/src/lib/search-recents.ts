export type SearchKind = "issue" | "document" | "decision" | "project";

export interface SearchPick {
  readonly kind: SearchKind;
  /** The issue's, decision's or project's key; a document's ID. */
  readonly key: string;
  readonly title: string;
  /** Null for a document found in every project: its home may be an initiative. */
  readonly projectKey: string | null;
}

let current: {
  readonly user: string;
  readonly items: readonly SearchPick[];
} | null = null;

export function recentSearches(user: string): readonly SearchPick[] {
  return current?.user === user ? current.items : [];
}

export function rememberSearch(user: string, pick: SearchPick) {
  const items = recentSearches(user).filter(
    (item) => item.key !== pick.key || item.kind !== pick.kind,
  );

  current = { user, items: [pick, ...items].slice(0, 5) };
}

export function clearRecentSearches() {
  current = null;
}
