import type { Initiative } from "@/integrations/initiatives/types.ts";

export const initiativeStatuses = [
  "planned",
  "active",
  "completed",
  "canceled",
] as const;

/** Keep the whole branch within the API's five levels, including archived descendants. */
export function possibleParents(
  initiative: Initiative,
  all: readonly Initiative[],
) {
  const descendants = all.filter((item) =>
    item.path.some(({ id }) => id === initiative.id),
  );

  const depth = Math.max(
    0,
    ...descendants.map((item) => item.level - initiative.level),
  );

  const excluded = new Set([initiative.id, ...descendants.map(({ id }) => id)]);

  return all.filter(
    (item) =>
      !excluded.has(item.id) &&
      !item.archived &&
      !item.ancestorArchived &&
      (item.status === "active" || item.status === "planned") &&
      item.level + 1 + depth <= 5,
  );
}
