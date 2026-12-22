import { Button } from "@/components/ui/button.tsx";
import { Panel } from "@/components/patterns/Panel.tsx";
import { ProblemState } from "@/components/patterns/ProblemState.tsx";
import { RefreshNotice } from "@/components/patterns/RefreshNotice.tsx";
import { Skeleton } from "@/components/patterns/Skeleton.tsx";
import { useDocumentTypes } from "@/integrations/projects/document-types.ts";
import { toApiError, unlessGone } from "@/lib/api/errors.ts";

import { AddType } from "./AddType.tsx";
import { RowActions } from "./RowActions.tsx";

export function DocumentTypes() {
  const query = useDocumentTypes();
  const data = unlessGone(query.data, query.error);

  if (!data)
    return query.error ? (
      <ProblemState
        error={toApiError(query.error)}
        what="document types"
        onRetry={() => {
          void query.refetch();
        }}
      />
    ) : (
      <Skeleton label="Loading document types" variant="block" height={180} />
    );

  return (
    <Panel title="Document types" headingLevel={2} className="mb-4">
      <p className="text-sm text-muted-foreground">
        Types apply across the organisation. Retiring a type keeps existing
        documents and approval rules intact.
      </p>
      <RefreshNotice failed={query.isError} />
      {data.more ? (
        <p>Only the first {data.items.length} types are shown.</p>
      ) : null}
      {data.canManage ? <AddType /> : null}
      {data.items.length > 0 ? (
        <ul className="divide-y divide-line">
          {data.items.map((row) => (
            <li
              className="flex flex-wrap items-center justify-between gap-2 py-2"
              key={row.id}
            >
              <span className="min-w-0 text-sm wrap-anywhere">
                {row.name}
                {row.isActive ? null : (
                  <span className="ml-2 rounded bg-muted px-2 py-0.5 text-xs text-muted-foreground">
                    Retired
                  </span>
                )}
              </span>
              {data.canManage ? <RowActions row={row} /> : null}
            </li>
          ))}
        </ul>
      ) : (
        <p>No document types yet.</p>
      )}
      {query.isError ? (
        <Button
          variant="outline"
          size="sm"
          onClick={() => {
            void query.refetch();
          }}
        >
          Reload types
        </Button>
      ) : null}
    </Panel>
  );
}
