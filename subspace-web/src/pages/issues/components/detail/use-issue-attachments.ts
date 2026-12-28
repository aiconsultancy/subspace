import { useLayoutEffect, useRef, useState } from "react";

import { useAttachments } from "@/integrations/issues/queries.ts";
import { useFileDrop } from "@/pages/issues/components/files/use-file-drop.ts";
import { usePastedFiles } from "@/pages/issues/components/files/use-pasted-files.ts";
import { useAttachmentUploads } from "@/pages/issues/components/files/use-target-uploads.ts";

import { addIds } from "./use-moving-focus.ts";

/**
 * An issue's files, those being added, and what to show for them: "loading"
 * for the first read only, and "empty" when the last good read found none and
 * no upload or removed files show.
 */
export function useIssueAttachments(
  issueKey: string,
  canEdit: boolean,
  pasteEnabled: boolean,
  onPress: () => void,
) {
  const attachments = useAttachments(issueKey, true);

  const uploads = useAttachmentUploads(
    { key: issueKey, kind: "attachment" },
    canEdit,
  );

  const [removedOpen, setRemovedOpen] = useState(false);
  const inUse = canEdit && (uploads.entries.length > 0 || removedOpen);

  let view: "loading" | "empty" | "panel" = "panel";

  if (!inUse && attachments.isPending && !attachments.isFetched)
    view = "loading";
  else if (!inUse && attachments.data?.length === 0) view = "empty";

  const [dropped, setDropped] = useState(false);

  // Of its own, so that only the place under the files says it takes them.
  const rowDrop = useFileDrop(canEdit, (files) => {
    setDropped(true);
    uploads.handleFiles(files);
  });

  const handleFiles = (files: readonly File[]) => {
    onPress();
    uploads.handleFiles(files);
  };

  usePastedFiles(canEdit && pasteEnabled, handleFiles);

  const { isError, isFetching, isFetched, isPending, refetch } = attachments;
  const heading = useRef<HTMLHeadingElement>(null);
  const retried = useRef(false);

  // Retry goes once the files are read. Its focus goes to what took its place.
  useLayoutEffect(() => {
    if (!retried.current || isFetching) return;

    retried.current = false;

    if (isError || document.activeElement !== document.body) return;

    const add = document.querySelector<HTMLElement>(`#${addIds.files}`);

    (view === "empty" ? add : heading.current)?.focus();
  });

  return {
    attachments,
    heading,
    /** A failed read, also while it is tried again. */
    failed: isError || (isPending && isFetched),
    handleRetry: () => {
      if (isFetching) return;

      retried.current = true;
      void refetch();
    },
    uploads: { ...uploads, handleFiles },
    view,
    rowDrop,
    /** Files were dropped on the row, so more may follow there. */
    dropped: canEdit && dropped,
    removedOpen,
    handleRemovedOpen: (open: boolean) => {
      onPress();
      setRemovedOpen(open);
    },
  };
}

export type IssueAttachments = ReturnType<typeof useIssueAttachments>;
