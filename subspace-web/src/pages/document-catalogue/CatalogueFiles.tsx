import { useBlocker } from "@tanstack/react-router";

import { ConfirmDialog } from "@/components/patterns/ConfirmDialog.tsx";
import { useIdentity } from "@/integrations/identity/queries.ts";
import { canEditWorkIn } from "@/integrations/issues/access.ts";
import { useIssueUploadList } from "@/integrations/issues/uploads.ts";
import { ProjectAttachmentsPanel } from "@/pages/projects/components/ProjectAttachmentsPanel.tsx";

import type { Project } from "@/integrations/projects/types.ts";

/** Reuse the project upload queue and warn before leaving its visible progress. */
export function CatalogueFiles({ project }: { readonly project: Project }) {
  const identity = useIdentity();
  const { entries } = useIssueUploadList({ kind: "project", key: project.key });
  const sending = entries.some(({ state }) => state !== "failed");

  const blocker = useBlocker({
    withResolver: true,
    // The session queue owns the tab-wide unload warning.
    enableBeforeUnload: false,
    shouldBlockFn: ({ current, next }) =>
      sending &&
      !(
        current.routeId === "/_shell/documents/" &&
        next.routeId === current.routeId &&
        next.search.project === current.search.project &&
        next.search.tab === current.search.tab
      ) &&
      !(
        current.routeId === "/_shell/projects/$projectKey/documents/" &&
        next.routeId === current.routeId &&
        next.params.projectKey === current.params.projectKey &&
        next.search.tab === current.search.tab
      ),
  });

  return (
    <>
      <ProjectAttachmentsPanel
        projectKey={project.key}
        headingLevel={2}
        canEdit={canEditWorkIn(identity, project)}
      />
      <ConfirmDialog
        open={blocker.status === "blocked"}
        question="Leave while files are uploading?"
        description="Uploads continue while this browser tab stays open. Stay to see their progress."
        cancel="Stay"
        confirm="Leave"
        onCancel={() => {
          blocker.reset?.();
        }}
        onConfirm={(event) => {
          event.preventDefault();
          blocker.proceed?.();
        }}
      />
    </>
  );
}
