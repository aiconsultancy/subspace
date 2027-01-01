import { Panel } from "@/components/patterns/Panel.tsx";
import { RefreshNotice } from "@/components/patterns/RefreshNotice.tsx";
import { Button } from "@/components/ui/button.tsx";
import { useRelations } from "@/integrations/issues/queries.ts";
import { useWatchOthers } from "@/integrations/live/activity.ts";
import { isApiError } from "@/lib/api/errors.ts";
import { mergeRelationPages } from "@/pages/issues/relations.ts";
import { flatRow } from "@/pages/issues/tree.ts";
import { IssueRow } from "@/pages/issues/components/list/IssueRow.tsx";

import type { IssueDetail, RelationKind } from "@/integrations/issues/types.ts";

const kinds: readonly {
  readonly kind: RelationKind;
  readonly label: string;
}[] = [
  { kind: "blockedBy", label: "Blocked by" },
  { kind: "blocks", label: "Blocks" },
  { kind: "relatedTo", label: "Related to" },
  { kind: "duplicateOf", label: "Duplicate of" },
  { kind: "duplicatedBy", label: "Duplicated by" },
];

/** Continue from the detail, preserving the first occurrence of overlapping rows. */
export function RelationsPanel({ issue }: { readonly issue: IssueDetail }) {
  const first = issue.relations;
  const rest = useRelations(issue.identifier, first.nextCursor);
  const items = mergeRelationPages(first, rest.data?.pages);

  useWatchOthers(items.map(({ projectKey }) => projectKey));

  if (
    isApiError(rest.error, "forbidden") ||
    isApiError(rest.error, "accessRequired") ||
    isApiError(rest.error, "notFound") ||
    isApiError(rest.error, "issueNotFound")
  )
    return (
      <Panel title="Relations">
        <p className="text-sm text-muted-foreground">
          Relations are unavailable.
        </p>
      </Panel>
    );

  if (items.length === 0 && first.nextCursor === null) return null;

  return (
    <Panel title="Relations">
      {kinds.flatMap(({ kind, label }) => {
        const rows = items.filter((item) => item.kind === kind);

        return rows.length === 0
          ? []
          : [
              <div key={kind} className="flex flex-col">
                <h4 className="border-t border-line pt-2 pb-1 text-xs font-semibold text-muted-foreground">
                  {label}
                </h4>
                {rows.map((relation) => (
                  <IssueRow
                    key={`${kind}:${relation.id}`}
                    row={flatRow(relation)}
                    showDate={false}
                  />
                ))}
              </div>,
            ];
      })}
      <RefreshNotice failed={rest.isRefetchError} />
      {rest.isError && !rest.isRefetchError ? (
        <p role="alert" className="text-sm text-muted-foreground">
          Could not load all relations.
        </p>
      ) : null}
      {rest.hasNextPage || rest.isError ? (
        <Button
          className="self-center"
          type="button"
          variant="outline"
          disabled={rest.isFetching}
          onClick={() => {
            if (rest.isError && !rest.isFetchNextPageError) void rest.refetch();
            else void rest.fetchNextPage({ cancelRefetch: false });
          }}
        >
          {rest.isError ? "Retry loading relations" : "Load more relations"}
        </Button>
      ) : null}
    </Panel>
  );
}
