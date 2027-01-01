import { readLatest } from "@/integrations/live/refresh.ts";
import { useServices } from "@/app/services-context.ts";
import { issueKeys } from "@/integrations/issues/keys.ts";
import { useEditIssue } from "@/integrations/issues/mutations.ts";
import { issueQuery } from "@/integrations/issues/queries.ts";
import { toApiError } from "@/lib/api/errors.ts";

import { IssueEditorDrawer } from "./IssueEditorDrawer.tsx";
import { editBody } from "./editor-model.ts";

import type { IssueDetail } from "@/integrations/issues/types.ts";
import type { EditorField } from "./editor-model.ts";

export interface EditIssueDrawerProps {
  readonly issue: IssueDetail;
  /** The key or ID that the page was opened with. */
  readonly pageKey: string;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  /** The field to focus. */
  readonly first: EditorField;
  readonly onCloseAutoFocus?: ((event: Event) => void) | undefined;
}

/**
 * The Edit issue (or Edit tracker) drawer: sends only the changed fields
 * with the version it opened with; nothing changed just closes it.
 */
export function EditIssueDrawer({
  issue,
  pageKey,
  open,
  onOpenChange,
  first,
  onCloseAutoFocus,
}: EditIssueDrawerProps) {
  const { api, queryClient } = useServices();
  const key = issue.identifier;
  const edit = useEditIssue(key, pageKey);

  return (
    <IssueEditorDrawer
      open={open}
      onOpenChange={onOpenChange}
      onCloseAutoFocus={onCloseAutoFocus}
      mode={{ kind: "edit", issue, first }}
      onSubmit={async (values, _effective, start) => {
        const body = editBody(
          values,
          start.values,
          start.version ?? issue.version,
        );

        if (body !== null)
          try {
            await edit.mutateAsync(body);
          } catch (error) {
            const failure = toApiError(error);

            // The page shows what the person can do now, or that the issue is gone.
            if (failure.kind === "forbidden" || failure.kind === "notFound")
              void queryClient.invalidateQueries({
                queryKey: issueKeys.detail(pageKey),
              });

            if (failure.kind !== "savedNotRead") throw failure;
          }

        onOpenChange(false);
      }}
      onReload={async () =>
        readLatest(queryClient, { ...issueQuery(api, key), staleTime: 0 })
      }
    />
  );
}
