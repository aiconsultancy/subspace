import { useNavigate } from "@tanstack/react-router";

import { useCreateIssue } from "@/integrations/issues/mutations.ts";
import { useUploadQueue } from "@/pages/issues/components/files/use-issue-uploads.ts";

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
}: NewIssueDrawerProps) {
  const create = useCreateIssue();
  const uploads = useUploadQueue();
  const navigate = useNavigate();

  return (
    <IssueEditorDrawer
      open={open}
      onOpenChange={onOpenChange}
      mode={{ kind: "create", projects, projectKey }}
      onSubmit={async (values, effective, _start, files) => {
        const issue = await create.mutateAsync(
          createBody(values, effective.stateId, effective.assigneeId),
        );

        uploads.send(issue.identifier, files);
        onOpenChange(false);
        await navigate({
          to: "/issues/$issueKey",
          params: { issueKey: issue.identifier },
        });
      }}
    />
  );
}
