import { useIssueExcerpt } from "./use-issue-excerpt.ts";

import type { IssueSummary } from "@/integrations/issues/types.ts";

/** The preview's words: the summary, or the opening of the description. */
export function PreviewExcerpt({ issue }: { readonly issue: IssueSummary }) {
  const excerpt = useIssueExcerpt(issue);

  if (excerpt.loading)
    return <p className="text-muted-foreground">Reading the description…</p>;

  if (excerpt.text === null)
    return (
      <p className="text-muted-foreground">The description did not load.</p>
    );

  if (excerpt.text === "")
    return <p className="text-muted-foreground">No summary or description.</p>;

  return <p className="line-clamp-3 text-foreground">{excerpt.text}</p>;
}
