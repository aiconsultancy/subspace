import { useState } from "react";

import { PageHeader } from "@/components/patterns/PageHeader.tsx";
import { ProblemState } from "@/components/patterns/ProblemState.tsx";
import { OutsideInitiative } from "@/pages/projects/OutsideInitiative.tsx";
import { RefreshNotice } from "@/components/patterns/RefreshNotice.tsx";
import { Skeleton } from "@/components/patterns/Skeleton.tsx";
import { useIssuePage } from "@/pages/issues/use-issue-page.ts";

import { EditIssueAction } from "./EditIssueAction.tsx";
import { IssueDraftGuard } from "./IssueDraftGuard.tsx";
import { IssueDetailView } from "./IssueDetailView.tsx";

/** The issue page for one key: header, then the issue, its loading or its problem. */
export function IssueScreen({ issueKey }: { readonly issueKey: string }) {
  const [editing, setEditing] = useState(false);
  const [first, setFirst] = useState<"title" | "description">("title");
  const [propertyDirty, setPropertyDirty] = useState(false);
  const [accessResets, setAccessResets] = useState(0);

  const page = useIssuePage(issueKey, () => {
    setEditing(false);
    setAccessResets((count) => count + 1);
  });

  const { issue } = page;

  // The issue went away (404 or 403): nothing is left to edit.
  if (!issue && editing) setEditing(false);

  const actions =
    issue && page.canEdit ? (
      <EditIssueAction
        issue={issue}
        issueKey={issueKey}
        open={editing}
        onOpenChange={(open) => {
          if (open) setFirst("title");
          setEditing(open);
        }}
        first={first}
      />
    ) : null;

  return (
    <IssueDraftGuard
      issueKey={issueKey}
      failure={page.failure}
      propertyDirty={propertyDirty}
    >
      {issue ? (
        <PageHeader
          title={issueKey}
          width="full"
          description={issue.type === "tracker" ? "Tracker" : "Issue"}
          actions={actions}
        />
      ) : (
        <PageHeader title={issueKey} width="full" />
      )}
      <OutsideInitiative initiativeId={page.project?.initiativeId} />
      <RefreshNotice failed={page.refreshFailed} />
      {issue ? (
        <IssueDetailView
          key={accessResets}
          issueKey={issueKey}
          issue={issue}
          project={page.project}
          canEdit={page.canEdit}
          viewer={page.viewer}
          states={page.states}
          userId={page.userId}
          onPropertyDirtyChange={setPropertyDirty}
          onAddDescription={() => {
            setFirst("description");
            setEditing(true);
          }}
        />
      ) : null}
      {!issue && page.failure ? (
        <ProblemState
          error={page.failure}
          what="issue"
          onRetry={page.handleRetry}
        />
      ) : null}
      {!issue && !page.failure ? (
        <Skeleton variant="block" height={320} label="Loading the issue" />
      ) : null}
    </IssueDraftGuard>
  );
}
