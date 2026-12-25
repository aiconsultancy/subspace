import { AttachmentDropZone } from "./AttachmentDropZone.tsx";
import { UploadList } from "./UploadList.tsx";
import { useAttachmentUploads } from "./use-target-uploads.ts";

import type { IssueUploadTarget } from "@/integrations/issues/types.ts";
import type { ReactNode } from "react";

export interface FileDropAreaProps {
  readonly target: Extract<
    IssueUploadTarget,
    { kind: "attachment" | "project" }
  >;
  /** The person may add files: the upload list and drop zone show only then. */
  readonly canEdit: boolean;
  /** Whether this area owns file pastes on the page. */
  readonly pasteEnabled: boolean;
  /** The files already there, above the uploads. */
  readonly children?: ReactNode;
  /** Shown below the drop zone to people who may edit. */
  readonly footer?: ReactNode;
}

/**
 * The body of a files panel: its files, then, for people who may edit,
 * the files being added and the drop zone. The whole area takes dropped
 * files, as a shortcut for "Add files", which the keyboard reaches.
 */
export function FileDropArea({
  target,
  canEdit,
  pasteEnabled,
  children,
  footer,
}: FileDropAreaProps) {
  const { drop, ...uploads } = useAttachmentUploads(
    target,
    canEdit,
    pasteEnabled,
  );

  return (
    <div
      className="flex flex-col gap-3"
      onDragEnter={drop.handleDragEnter}
      onDragOver={drop.handleDragOver}
      onDragLeave={drop.handleDragLeave}
      onDrop={drop.handleDrop}
    >
      {children}
      {canEdit ? (
        <>
          <UploadList
            label="Files being added"
            cancellable
            entries={uploads.entries}
            onDismiss={uploads.handleDismiss}
            onRetry={uploads.handleRetry}
          />
          <AttachmentDropZone
            dragging={drop.dragging}
            onFiles={uploads.handleFiles}
          />
          {footer}
        </>
      ) : null}
    </div>
  );
}
