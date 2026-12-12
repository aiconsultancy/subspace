import type { ProjectEvidence } from "./types.ts";

/** Present rows from the accepted pages. */
export function projectEvidenceResults({
  pages,
}: {
  readonly pages: readonly ProjectEvidence[];
}) {
  const [first] = pages;

  if (first === undefined) return;

  const rows = pages.flatMap(({ items }) => items);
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
