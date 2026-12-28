import { useProjectAttachments } from "@/integrations/projects/queries.ts";
import { useAttachmentUploads } from "@/pages/issues/components/files/use-target-uploads.ts";

/** A project's files and those being added. The page's file pastes are for them. */
export function useProjectFiles(projectKey: string, canEdit: boolean) {
  const attachments = useProjectAttachments(projectKey);

  const uploads = useAttachmentUploads(
    { key: projectKey, kind: "project" },
    canEdit,
    true,
  );

  return { attachments, uploads };
}
