import { useChildren } from "@/integrations/issues/queries.ts";
import { useWatchOthers } from "@/integrations/live/activity.ts";
import { flatRow } from "@/pages/issues/tree.ts";
import { IssueRow } from "@/pages/issues/components/list/IssueRow.tsx";

import { useIssueOrder } from "@/pages/issues/components/list/use-issue-order.ts";
import { OrderNotice } from "@/pages/issues/components/list/OrderNotice.tsx";
import { OrderedRows } from "@/pages/issues/components/list/OrderedRows.tsx";
import { RefreshNotice } from "@/components/patterns/RefreshNotice.tsx";
import { Panel } from "@/components/patterns/Panel.tsx";

import type { IssueDetail } from "@/integrations/issues/types.ts";

/** The issue's sub-issues as flat rows; further pages are read when the first has more. */
export function SubIssuesPanel({
  issue,
  canEdit,
}: {
  readonly issue: IssueDetail;
  readonly canEdit: boolean;
}) {
  const first = issue.children;

  const paged = Boolean(first?.nextCursor);
  const more = useChildren(issue.identifier, paged);
  const children = (paged ? more.data : undefined) ?? first?.items ?? [];

  useWatchOthers(children.map(({ projectKey }) => projectKey));

  const order = useIssueOrder(
    canEdit && (!paged || more.isSuccess),
    "subIssuePosition",
  );

  const notice = (
    <OrderNotice
      order={order}
      findCurrent={(id) => children.find((child) => child.id === id)}
    />
  );

  if (children.length === 0) return notice;

  const done = children.filter(
    (child) => child.state.type === "completed",
  ).length;

  return (
    <Panel
      title="Sub-issues"
      count={`${String(done)} of ${String(children.length)} done`}
    >
      <RefreshNotice failed={paged && more.isError} />
      {notice}
      <div className="-mx-4 -mb-4 overflow-hidden rounded-b-lg sm:-mx-6 sm:-mb-6">
        <OrderedRows
          rows={children.map((child) => flatRow(child))}
          order={order}
        >
          {(row) => <IssueRow row={row} showDate={false} />}
        </OrderedRows>
      </div>
    </Panel>
  );
}
