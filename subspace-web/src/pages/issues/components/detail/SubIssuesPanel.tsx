import { useChildren } from "@/integrations/issues/queries.ts";
import { flatRow } from "@/integrations/issues/tree.ts";
import { IssueRow } from "@/pages/issues/components/list/IssueRow.tsx";

import { Panel } from "@/components/patterns/Panel.tsx";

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
      <div className="-mx-4 -mb-4 overflow-hidden rounded-b-lg sm:-mx-6 sm:-mb-6">
        {children.map((child) => (
          <IssueRow key={child.id} row={flatRow(child)} showDate={false} />
        ))}
      </div>
    </Panel>
  );
}
