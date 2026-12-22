import { Link } from "@tanstack/react-router";
import { cn } from "cn";

import { DateText } from "@/components/patterns/DateText.tsx";
import { StateIcon } from "@/components/patterns/StateIcon.tsx";

import { RowMarks } from "./RowMarks.tsx";
import { RowMeta } from "./RowMeta.tsx";
import { RowPeople } from "./RowPeople.tsx";
import { TrackerChip } from "./TrackerChip.tsx";
import { trackerDisclosureWidth, useRowIndent } from "./use-row-indent.ts";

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
 * priority, owner and assignee, and the last change. Three lines on narrow
 * screens. Nothing inside is interactive.
 */
export function IssueRow({
  row,
  showDate = true,
  describedBy,
  indentForExpansion = false,
}: IssueRowProps) {
  const { issue, depth } = row;

  const { step, start, style } = useRowIndent(
    depth,
    indentForExpansion ? trackerDisclosureWidth : 0,
  );

  return (
    <Link
      to="/issues/$issueKey"
      params={{ issueKey: issue.identifier }}
      aria-describedby={describedBy}
      style={style}
      className={cn(
        "relative grid min-h-11 items-center gap-x-3 border-t border-line py-1.5 pr-4 text-sm text-foreground hover:bg-hair focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-solid focus-visible:outline-ring",
        showDate
          ? "grid-cols-[18px_70px_minmax(0,1fr)_auto_auto_56px] [grid-template-areas:'state_key_title_meta_people_date']"
          : "grid-cols-[18px_70px_minmax(0,1fr)_auto_auto] [grid-template-areas:'state_key_title_meta_people']",
        "max-[760px]:grid-cols-[18px_minmax(0,1fr)_auto] max-[760px]:gap-y-1 max-[760px]:pr-3 max-[760px]:[grid-template-areas:'state_key_people''title_title_title''meta_meta_meta']",
        depth > 0 && "bg-select/25",
      )}
    >
      <RowMarks marks={row.marks} step={step} start={start} />
      <span className="relative flex [grid-area:state]">
        <StateIcon type={issue.state.type} name={issue.state.name} />
        {row.stem ? (
          <span
            aria-hidden="true"
            className="absolute top-[18px] left-2 h-3 border-l border-muted-foreground/45"
          />
        ) : null}
      </span>
      <span className="font-mono text-[13px] text-muted-foreground tabular-nums [grid-area:key]">
        {issue.identifier}
      </span>
      <span className="flex min-w-0 items-center [grid-area:title] max-[760px]:items-start">
        {row.nestedUnder ? (
          <span className="sr-only">{`Sub-issue of ${row.nestedUnder.identifier}: `}</span>
        ) : null}
        {issue.type === "tracker" ? <TrackerChip /> : null}
        <span
          className={cn(
            "truncate max-[760px]:line-clamp-2 max-[760px]:whitespace-normal",
            row.done && "text-muted-foreground",
          )}
        >
          {issue.title}
        </span>
      </span>
      <RowMeta row={row} />
      <RowPeople issue={issue} />
      {showDate ? (
        <span className="text-right text-xs text-muted-foreground [grid-area:date] max-[760px]:hidden">
          <DateText value={issue.updatedAt} format="short" />
        </span>
      ) : null}
    </Link>
  );
}
