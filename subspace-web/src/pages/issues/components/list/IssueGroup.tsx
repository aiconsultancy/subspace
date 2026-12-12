import { use } from "react";

import { Icon } from "@/components/patterns/Icon.tsx";
import { RowPreviewsContext } from "@/pages/issues/components/preview/preview-context.ts";
import { RowPreview } from "@/pages/issues/components/preview/RowPreview.tsx";

import { IssueRow } from "./IssueRow.tsx";

import type { IssueGroupModel } from "@/pages/issues/tree.ts";

/**
 * One state's rows in a bordered, folding section; closed groups start
 * folded. Where the page allows, each row opens the issue's preview.
 */
export function IssueGroup({ group }: { readonly group: IssueGroupModel }) {
  const previews = use(RowPreviewsContext);

  return (
    <details
      open={!group.folded}
      className="group overflow-hidden rounded-lg border border-line bg-background"
    >
      <summary className="flex h-9 cursor-pointer list-none items-center gap-2 bg-pane px-4 text-[13px] font-semibold text-strong select-none focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-solid focus-visible:outline-ring [&::-webkit-details-marker]:hidden">
        <Icon
          name="chevronDown"
          size={14}
          className="-rotate-90 text-muted-foreground transition-transform group-open:rotate-0"
        />
        {group.name}
        <span className="font-normal text-muted-foreground tabular-nums">
          {group.count}
        </span>
      </summary>
      <div className="overflow-x-auto">
        {group.rows.map((row) =>
          previews ? (
            <RowPreview key={row.issue.id} row={row}>
              {(describedBy) => (
                <IssueRow row={row} describedBy={describedBy} />
              )}
            </RowPreview>
          ) : (
            <IssueRow key={row.issue.id} row={row} />
          ),
        )}
      </div>
    </details>
  );
}
