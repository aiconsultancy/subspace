import type { IssueRelation } from "@/integrations/issues/types.ts";
import type { Page } from "@/lib/api/pages.ts";

/** Keep the first occurrence of overlapping rows, including the detail's page. */
export function mergeRelationPages(
  first: Page<IssueRelation>,
  pages: readonly Page<IssueRelation>[] = [],
) {
  const seen = new Set<string>();

  return [first, ...pages].flatMap((page) =>
    page.items.filter(({ kind, id }) => {
      const key = `${kind}:${id}`;

      if (seen.has(key)) return false;

      seen.add(key);

      return true;
    }),
  );
}
