import { Link } from "@tanstack/react-router";
import { cn } from "cn";

import { DateText } from "@/components/patterns/DateText.tsx";
import { StateIcon } from "@/components/patterns/StateIcon.tsx";

import { RowMarks } from "./RowMarks.tsx";
import { RowMeta } from "./RowMeta.tsx";
import { RowPeople } from "./RowPeople.tsx";
import { TrackerChip } from "./TrackerChip.tsx";

import { useIssueReturnSearch } from "@/pages/issues/issue-return-search-context.ts";

import type { IssueRowModel } from "@/pages/issues/tree.ts";

export interface IssueRowProps {
  readonly row: IssueRowModel;
  /** Draw the date column (lists); rows on an issue page leave it out. */
  readonly showDate?: boolean;
  /** The open preview's id, while the row's preview is open. */
  readonly describedBy?: string | undefined;
  readonly indentForExpansion?: boolean;
}

/**
 * One issue as a link: state, key, title, parent marker, progress, labels,
 * priority, owner and assignee, and the last change. Three lines where the
 * row itself is narrow, whatever the window has room for. The title keeps
 * some room on one line too: the details wrap instead. Nothing inside is
 * interactive.
 */
export function IssueRow({
  row,
  showDate = true,
  describedBy,
  indentForExpansion = false,
}: IssueRowProps) {
  const { issue, depth } = row;
  const search = useIssueReturnSearch();

  return (
    <div className="@container">
      <Link
        to="/issues/$issueKey"
        params={{ issueKey: issue.identifier }}
        search={search}
        aria-describedby={describedBy}
        style={{ "--row-depth": depth }}
        className={cn(
          "relative grid h-full min-h-11 items-center gap-x-3 border-t border-line py-1.5 pr-4 pl-[calc(var(--row-start)+var(--row-depth)*var(--row-step))] text-sm text-foreground hover:bg-hair focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-solid focus-visible:outline-ring",
          "[--row-step:30px] narrow-row:[--row-step:22px]",
          // Beyond the row's own edge, room for the disclosure button.
          indentForExpansion
            ? "[--row-start:40px] narrow-row:[--row-start:36px]"
            : "[--row-start:16px] narrow-row:[--row-start:12px]",
          showDate
            ? "grid-cols-[18px_70px_minmax(13rem,1fr)_minmax(0,auto)_auto_auto] [grid-template-areas:'state_key_title_meta_people_date']"
            : "grid-cols-[18px_70px_minmax(13rem,1fr)_minmax(0,auto)_auto] [grid-template-areas:'state_key_title_meta_people']",
          "narrow-row:grid-cols-[18px_minmax(0,1fr)_auto] narrow-row:gap-y-1 narrow-row:pr-3 narrow-row:[grid-template-areas:'state_key_people''title_title_title''meta_meta_meta']",
          depth > 0 && "bg-select/25",
        )}
      >
        <RowMarks marks={row.marks} />
        {row.stem ? (
          <span
            aria-hidden="true"
            className="pointer-events-none absolute top-[calc(50%+10px)] bottom-0 left-[calc(var(--row-start)+8px+var(--row-depth)*var(--row-step))] border-l border-muted-foreground/45 narrow-row:hidden"
          />
        ) : null}
        <span className="flex [grid-area:state]">
          <StateIcon type={issue.state.type} name={issue.state.name} />
        </span>
        <span className="font-mono text-[13px] text-muted-foreground tabular-nums [grid-area:key]">
          {issue.identifier}
        </span>
        <span className="flex min-w-0 items-center [grid-area:title] narrow-row:items-start">
          {row.nestedUnder ? (
            <span className="sr-only">{`Sub-issue of ${row.nestedUnder.identifier}: `}</span>
          ) : null}
          {issue.type === "tracker" ? <TrackerChip /> : null}
          <span
            className={cn(
              "truncate narrow-row:line-clamp-2 narrow-row:whitespace-normal",
              row.done && "text-muted-foreground",
            )}
          >
            {issue.title}
          </span>
        </span>
        <RowMeta row={row} />
        <RowPeople issue={issue} />
        {showDate ? (
          <span className="w-[56px] text-right text-xs text-muted-foreground [grid-area:date] narrow-row:hidden @max-issue-date:hidden">
            <DateText value={issue.updatedAt} format="short" />
          </span>
        ) : null}
      </Link>
    </div>
  );
}
