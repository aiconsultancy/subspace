import type { ProjectEvidence, ProjectEvidenceGroup } from "./types.ts";

/** Place runs of new groups using their neighbours in the later directory. */
function addGroups(
  groups: ProjectEvidenceGroup[],
  incoming: readonly ProjectEvidenceGroup[],
) {
  const known = new Set(groups.map(({ key }) => key));
  let additions: ProjectEvidenceGroup[] = [];
  let previous: string | undefined;

  for (const group of incoming) {
    if (!known.has(group.key)) {
      additions.push(group);
      continue;
    }

    if (additions.length > 0) {
      const previousKey = previous;
      const after = groups.findIndex(({ key }) => key === previousKey);
      const before = groups.findIndex(({ key }) => key === group.key);

      groups.splice(after < before ? before : groups.length, 0, ...additions);
      additions = [];
    }

    previous = group.key;
  }

  if (additions.length > 0) {
    const position =
      previous === undefined
        ? groups.length
        : groups.findIndex(({ key }) => key === previous) + 1;

    groups.splice(position, 0, ...additions);
  }
}

/** The first page's totals and all loaded rows, with their merged group directory. */
export function projectEvidenceResults({
  pages,
}: {
  readonly pages: readonly ProjectEvidence[];
}) {
  const first = pages[0];

  if (first === undefined) return;

  const groups = [...first.groups];

  for (const page of pages.slice(1)) addGroups(groups, page.groups);

  const rows = pages.flatMap((page) => page.items);
  const byGroup = Map.groupBy(rows, (row) => row.groupKey);

  return {
    summary: first.summary,
    rows,
    groups: groups.map((group) => ({
      group,
      rows: byGroup.get(group.key) ?? [],
    })),
  };
}

export type ProjectEvidenceResult = NonNullable<
  ReturnType<typeof projectEvidenceResults>
>;
