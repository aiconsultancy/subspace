import { Panel } from "@/components/patterns/Panel.tsx";
import { useAttachments } from "@/integrations/issues/queries.ts";

import { AttachmentDropZone } from "@/pages/issues/components/files/AttachmentDropZone.tsx";
import { UploadList } from "@/pages/issues/components/files/UploadList.tsx";
import { useAttachmentUploads } from "@/pages/issues/components/files/use-target-uploads.ts";

import { AttachmentTiles } from "./AttachmentTiles.tsx";
import { RemovedAttachments } from "./RemovedAttachments.tsx";
import { useAttachmentRemoval } from "./use-attachment-removal.ts";

import type { ReactNode } from "react";

export interface AttachmentsPanelProps {
  readonly issueKey: string;
  /** The person may add and remove files. */
  readonly canEdit: boolean;
  /** Whether this panel owns file pastes on the page. */
  readonly pasteEnabled?: boolean;
  readonly note?: ReactNode;
}

/**
 * The issue's files as tiles that open the file viewer. People who may
 * edit the issue add files (picked, dropped or pasted, each with its
 * progress, and Retry if sending failed) and remove them, with Undo and a list of removed files to
 * restore from. Without files or rights to add them, the panel is hidden.
 */
export function AttachmentsPanel({
  issueKey,
  canEdit,
  pasteEnabled = true,
  note,
}: AttachmentsPanelProps) {
  const attachments = useAttachments(issueKey, true);

  const { drop, ...uploads } = useAttachmentUploads(
    { key: issueKey, kind: "attachment" },
    canEdit,
    pasteEnabled,
  );

  const removal = useAttachmentRemoval(issueKey);
  const items = attachments.data ?? [];

  if (items.length === 0 && !canEdit) return null;

  return (
    <Panel
      title="Attachments"
      count={items.length > 0 ? String(items.length) : undefined}
    >
      {/* Dropping files is a shortcut for "Add files", which the keyboard reaches. */}
      <div
        className="flex flex-col gap-3"
        onDragEnter={drop.handleDragEnter}
        onDragOver={drop.handleDragOver}
        onDragLeave={drop.handleDragLeave}
        onDrop={drop.handleDrop}
      >
        {items.length > 0 || (note !== undefined && note !== null) ? (
          <div className="flex flex-wrap items-center gap-x-3.5 gap-y-2.5">
            {items.length > 0 ? (
              <div
                className={
                  items.length === 1
                    ? "w-[176px] max-w-full only:w-full"
                    : "w-full"
                }
              >
                <AttachmentTiles
                  items={items}
                  canEdit={canEdit}
                  busy={removal.busy}
                  onRemove={removal.handleRemove}
                />
              </div>
            ) : null}
            {note}
          </div>
        ) : null}
        {canEdit ? (
          <>
            <UploadList
              label="Files being added"
              entries={uploads.entries}
              onDismiss={uploads.handleDismiss}
              onRetry={uploads.handleRetry}
            />
            <AttachmentDropZone
              dragging={drop.dragging}
              onFiles={uploads.handleFiles}
            />
            <RemovedAttachments
              issueKey={issueKey}
              busy={removal.busy}
              onRestore={removal.handleRestore}
            />
          </>
        ) : null}
      </div>
    </Panel>
  );
}
