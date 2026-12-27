import { useState } from "react";

import { useAttachments } from "@/integrations/issues/queries.ts";
import { usePageFileDrop } from "@/pages/issues/components/files/use-file-drop.ts";
import { useAttachmentUploads } from "@/pages/issues/components/files/use-target-uploads.ts";

/**
 * An issue's files, those being added, and what to show for them. Only a
 * successful read that finds no files is "empty", and not while files are
 * being added, one has failed or the removed files are open.
 */
export function useIssueAttachments(
  issueKey: string,
  canEdit: boolean,
  pasteEnabled: boolean,
) {
  const attachments = useAttachments(issueKey, true);

  const uploads = useAttachmentUploads(
    { key: issueKey, kind: "attachment" },
    canEdit,
    pasteEnabled,
  );

  const [removedOpen, setRemovedOpen] = useState(false);
  const inUse = canEdit && (uploads.entries.length > 0 || removedOpen);

  let view: "loading" | "empty" | "panel" = "panel";

  if (!inUse && attachments.isPending) view = "loading";
  else if (!inUse && attachments.isSuccess && attachments.data.length === 0)
    view = "empty";

  // The whole page stands in for the drop zone while that is not showing.
  const dragging = usePageFileDrop(
    canEdit && view !== "panel",
    uploads.handleFiles,
  );

  return { attachments, uploads, view, dragging, removedOpen, setRemovedOpen };
}

export type IssueAttachments = ReturnType<typeof useIssueAttachments>;
