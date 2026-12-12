import { replaceEqualDeep } from "@tanstack/react-query";

import type { ProjectEvidence, ProjectEvidenceRow } from "./types.ts";

/** Present rows only from pages that agree with the first page's snapshot. */
export function projectEvidenceResults({
  pages,
}: {
  readonly pages: readonly ProjectEvidence[];
}) {
  const [first, ...later] = pages;

  if (first === undefined) return;

  const snapshotChanged = later.some(
    (page) =>
      replaceEqualDeep(first.summary, page.summary) !== first.summary ||
      replaceEqualDeep(first.groups, page.groups) !== first.groups,
  );

  const byIssue = new Map<string, ProjectEvidenceRow>();

  for (const page of snapshotChanged ? [first] : pages) {
    for (const row of page.items) {
      // Keep the later copy in its new position if an issue moved past the cursor.
      byIssue.delete(row.id);
      byIssue.set(row.id, row);
    }
  }

  const rows = [...byIssue.values()];
  const byGroup = Map.groupBy(rows, (row) => row.groupKey);

  return {
    snapshotChanged,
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
