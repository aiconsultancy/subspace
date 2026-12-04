import { Markdown } from "@/components/content/index.ts";

import type { IssueDetail } from "@/integrations/issues/types.ts";

/** The summary as a lead, then the description; a note when there is neither. */
export function DescriptionPanel({ issue }: { readonly issue: IssueDetail }) {
  const summary = issue.summary?.trim() ?? "";
  const description = issue.description?.trim() ?? "";

  return (
    <section
      aria-label="Description"
      className="flex flex-col gap-3 rounded-lg border border-line bg-background p-5 max-[640px]:p-4"
    >
      {summary === "" ? null : (
        <p className="text-[15px] text-foreground">{summary}</p>
      )}
      {description === "" ? null : <Markdown source={description} />}
      {summary === "" && description === "" ? (
        <p className="text-[13px] text-muted-foreground">No description yet.</p>
      ) : null}
    </section>
  );
}
