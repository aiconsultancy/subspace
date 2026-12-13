import { replaceEqualDeep } from "@tanstack/react-query";

import type {
  EvidenceDirectory,
  ProjectEvidence,
  ProjectEvidenceSnapshot,
} from "./types.ts";

export function matchesEvidenceDirectory(
  first: EvidenceDirectory,
  later: EvidenceDirectory,
) {
  return (
    replaceEqualDeep(first.groups, later.groups) === first.groups &&
    replaceEqualDeep(first.summary, later.summary) === first.summary
  );
}

/** Preserve row order, but use the most recently received version of each issue. */
function evidenceRows(pages: readonly ProjectEvidence[]) {
  return [
    ...new Map(
      pages.flatMap(({ items }) => items.map((row) => [row.id, row] as const)),
    ).values(),
  ];
}

/** Infinite queries refetch as many pages as they hold. Retain all rows in
 * one page without a cursor, so the next fetch only reads page one. */
export function retireEvidenceCursor(snapshot: ProjectEvidenceSnapshot) {
  const [first] = snapshot.pages;

  if (
    first === undefined ||
    (snapshot.pages.length === 1 && first.nextCursor === null)
  )
    return snapshot;

  return {
    pages: [
      { ...first, items: evidenceRows(snapshot.pages), nextCursor: null },
    ],
    pageParams: [undefined],
  } satisfies ProjectEvidenceSnapshot;
}

/** Present rows from the accepted pages. */
export function projectEvidenceResults({
  pages,
}: {
  readonly pages: readonly ProjectEvidence[];
}) {
  const [first] = pages;

  if (first === undefined) return;

  const rows = evidenceRows(pages);
  const byGroup = Map.groupBy(rows, (row) => row.groupKey);

  return {
    summary: first.summary,
    rows,
    groups: first.groups.map((group) => ({
      group,
      rows: byGroup.get(group.key) ?? [],
    })),
  };
}

export type ProjectEvidenceResult = NonNullable<
  ReturnType<typeof projectEvidenceResults>
>;
