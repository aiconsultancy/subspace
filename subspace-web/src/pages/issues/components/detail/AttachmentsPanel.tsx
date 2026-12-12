import { Panel } from "@/components/patterns/Panel.tsx";
import { useAttachments } from "@/integrations/issues/queries.ts";

import { AttachmentDropZone } from "@/pages/issues/components/files/AttachmentDropZone.tsx";
import { UploadList } from "@/pages/issues/components/files/UploadList.tsx";
import { useFileDrop } from "@/pages/issues/components/files/use-file-drop.ts";
import { useAttachmentUploads } from "@/pages/issues/components/files/use-issue-uploads.ts";
import { usePastedFiles } from "@/pages/issues/components/files/use-pasted-files.ts";

import { AttachmentTiles } from "./AttachmentTiles.tsx";
import { RemovedAttachments } from "./RemovedAttachments.tsx";
import { useAttachmentRemoval } from "./use-attachment-removal.ts";

export interface AttachmentsPanelProps {
  readonly issueKey: string;
  /** The person may add and remove files. */
  readonly canEdit: boolean;
  readonly pasteEnabled?: boolean;
  readonly showEvidence: boolean;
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
  showEvidence,
}: AttachmentsPanelProps) {
  const attachments = useAttachments(issueKey, true);
  const uploads = useAttachmentUploads(issueKey);
  const removal = useAttachmentRemoval(issueKey);
  const drop = useFileDrop(canEdit, uploads.handleFiles);
  const items = attachments.data ?? [];

  usePastedFiles(canEdit && pasteEnabled, uploads.handleFiles);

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
        {items.length > 0 || showEvidence ? (
          <div className="flex flex-wrap items-center gap-x-3.5 gap-y-2.5">
            {items.length > 0 ? (
              <div
                className={
                  showEvidence && items.length === 1
                    ? "w-[176px] max-w-full"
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
            {showEvidence ? (
              <p className="text-[13px] text-muted-foreground">
                Working files stay here. Evidence is kept apart, above.
              </p>
            ) : null}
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
