import { useNavigate } from "@tanstack/react-router";

import { useServices } from "@/app/services-context.ts";
import { useCreateIssue } from "@/integrations/issues/mutations.ts";
import { useIssueUploads } from "@/integrations/issues/uploads.ts";

import { useIssueReturnSearch } from "@/pages/issues/issue-return-search-context.ts";

import { createBody } from "./editor-model.ts";
import { IssueEditorDrawer } from "./IssueEditorDrawer.tsx";

import type { Project } from "@/integrations/projects/types.ts";

export interface NewIssueDrawerProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  /** The projects the person can create issues in. */
  readonly projects: readonly Project[];
  /** The project to preselect, when the person can edit it. */
  readonly projectKey: string | null;
  /** The state to start in, else the project's default. */
  readonly stateId?: string | undefined;
  readonly tracker?: boolean | undefined;
  /** Takes the new issue's key instead of opening it. */
  readonly onCreated?: (issueKey: string) => void;
  /** Runs as the drawer closes; see `Drawer`. */
  readonly onCloseAutoFocus?: (event: Event) => void;
}

/**
 * The New issue drawer. After creating, it sends the files chosen for the
 * issue and opens it, where they show their progress (and Retry if one
 * fails): the issue is created whatever becomes of its files.
 */
export function NewIssueDrawer({
  open,
  onOpenChange,
  projects,
  projectKey,
  stateId,
  tracker,
  onCreated,
  onCloseAutoFocus,
}: NewIssueDrawerProps) {
  const create = useCreateIssue();
  const { sessionResets } = useServices();
  const uploads = useIssueUploads();
  const navigate = useNavigate();

  const search = useIssueReturnSearch();

  return (
    <IssueEditorDrawer
      open={open}
      onOpenChange={onOpenChange}
      onCloseAutoFocus={onCloseAutoFocus}
      mode={{ kind: "create", projects, projectKey, stateId, tracker }}
      onSubmit={async (values, effective, _start, files) => {
        const scope = sessionResets.scope();

        const issue = await create.mutateAsync(
          createBody(values, effective.stateId, effective.assigneeId),
        );

        if (!scope.current) return;

        uploads.send({ key: issue.identifier, kind: "attachment" }, files);
        // Before it closes, to tell this from a drawer closed while it saved.
        onCreated?.(issue.identifier);
        onOpenChange(false);

        if (!onCreated)
          await navigate({
            to: "/issues/$issueKey",
            params: { issueKey: issue.identifier },
            search,
          });
      }}
    />
  );
}
