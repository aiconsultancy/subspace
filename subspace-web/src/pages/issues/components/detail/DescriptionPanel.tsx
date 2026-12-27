import { DesignScreenshots } from "@/components/patterns/DesignScreenshots.tsx";
import { panelClass } from "@/components/patterns/classes.ts";
import { Markdown } from "@/components/content/index.ts";

import { addIds } from "./use-moving-focus.ts";

import type { IssueDetail } from "@/integrations/issues/types.ts";

/** The summary as a lead, then the description; nothing when there is neither. */
export function DescriptionPanel({ issue }: { readonly issue: IssueDetail }) {
  const summary = issue.summary?.trim() ?? "";
  const description = issue.description?.trim() ?? "";
  const described = summary !== "" || description !== "";

  return (
    <>
      <section
        id={described ? addIds.description : undefined}
        hidden={!described}
        tabIndex={-1}
        aria-label="Description"
        className={`${panelClass} flex flex-col gap-3 focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-ring`}
      >
        {summary === "" ? null : (
          <p className="text-[15px] text-foreground">{summary}</p>
        )}
        {description === "" ? null : <Markdown source={description} />}
      </section>
      <DesignScreenshots
        key={issue.id}
        mode="issue"
        issueId={issue.id}
        issueKey={issue.identifier}
      />
    </>
  );
}
