import { useNavigate } from "@tanstack/react-router";

import { useCreateIssue } from "@/integrations/issues/mutations.ts";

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
}

/** The New issue drawer; after creating, opens the new issue. */
export function NewIssueDrawer({
  open,
  onOpenChange,
  projects,
  projectKey,
}: NewIssueDrawerProps) {
  const create = useCreateIssue();
  const navigate = useNavigate();

  return (
    <IssueEditorDrawer
      open={open}
      onOpenChange={onOpenChange}
      mode={{ kind: "create", projects, projectKey }}
      onSubmit={async (values, effective) => {
        const issue = await create.mutateAsync(
          createBody(values, effective.stateId, effective.assigneeId),
        );

        onOpenChange(false);
        await navigate({
          to: "/issues/$issueKey",
          params: { issueKey: issue.identifier },
        });
      }}
    />
  );
}
