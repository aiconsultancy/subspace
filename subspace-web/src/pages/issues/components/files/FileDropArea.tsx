import { AttachmentDropZone } from "./AttachmentDropZone.tsx";
import { UploadList } from "./UploadList.tsx";

import type { ReactNode } from "react";
import type { AttachmentDropZoneProps } from "./AttachmentDropZone.tsx";
import type { AttachmentUploads } from "./use-target-uploads.ts";

export interface FileDropAreaProps extends Pick<
  AttachmentDropZoneProps,
  "buttonId" | "picker"
> {
  /** From `useAttachmentUploads`, so that a panel can close and keep them. */
  readonly uploads: AttachmentUploads;
  /** The person may add files: the upload list and drop zone show only then. */
  readonly canEdit: boolean;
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
  uploads,
  canEdit,
  buttonId,
  picker,
  children,
  footer,
}: FileDropAreaProps) {
  const { drop } = uploads;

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
            buttonId={buttonId}
            picker={picker}
          />
          {footer}
        </>
      ) : null}
    </div>
  );
}
