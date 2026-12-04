import { useChildren } from "@/integrations/issues/queries.ts";
import { flatRow } from "@/integrations/issues/tree.ts";
import { IssueRow } from "@/pages/issues/components/list/IssueRow.tsx";

import { Panel } from "./Panel.tsx";

import type { IssueDetail } from "@/integrations/issues/types.ts";

/** The issue's sub-issues as flat rows; further pages are read when the first has more. */
export function SubIssuesPanel({ issue }: { readonly issue: IssueDetail }) {
  const first = issue.children;

  const more = useChildren(
    issue.identifier,
    (first?.nextCursor ?? null) !== null,
  );

  const children = more.data ?? first?.items ?? [];

  if (children.length === 0) return null;

  const done = children.filter(
    (child) => child.state.type === "completed",
  ).length;

  return (
    <Panel
      title="Sub-issues"
      count={`${String(done)} of ${String(children.length)} done`}
    >
      <div className="-mx-5 -mb-5 overflow-hidden rounded-b-lg max-[640px]:-mx-4 max-[640px]:-mb-4">
        {children.map((child) => (
          <IssueRow key={child.id} row={flatRow(child)} showDate={false} />
        ))}
      </div>
    </Panel>
  );
}
