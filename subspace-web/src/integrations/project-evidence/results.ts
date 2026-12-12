import { replaceEqualDeep } from "@tanstack/react-query";

import type { ProjectEvidence, ProjectEvidenceRow } from "./types.ts";

type EvidenceSnapshot = Pick<ProjectEvidence, "summary" | "groups">;

/** A continuation must describe the same summary and group directory. */
export function sameEvidenceSnapshot(
  first: EvidenceSnapshot,
  page: EvidenceSnapshot,
) {
  return (
    replaceEqualDeep(first.summary, page.summary) === first.summary &&
    replaceEqualDeep(first.groups, page.groups) === first.groups
  );
}

/** Present rows from the accepted pages. */
export function projectEvidenceResults({
  pages,
}: {
  readonly pages: readonly ProjectEvidence[];
}) {
  const [first] = pages;

  if (first === undefined) return;

  const byIssue = new Map<string, ProjectEvidenceRow>();

  for (const page of pages) {
    for (const row of page.items) {
      // Keep the later copy in its new position if an issue moved past the cursor.
      byIssue.delete(row.id);
      byIssue.set(row.id, row);
    }
  }

  const rows = [...byIssue.values()];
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
