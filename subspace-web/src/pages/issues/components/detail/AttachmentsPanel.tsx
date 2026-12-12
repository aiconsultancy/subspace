import { Panel } from "@/components/patterns/Panel.tsx";
import { useAttachments } from "@/integrations/issues/queries.ts";

import { FileDropArea } from "@/pages/issues/components/files/FileDropArea.tsx";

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
  const removal = useAttachmentRemoval(issueKey);
  const items = attachments.data ?? [];

  if (items.length === 0 && !canEdit) return null;

  return (
    <Panel
      title="Attachments"
      count={items.length > 0 ? String(items.length) : undefined}
    >
      <FileDropArea
        target={{ key: issueKey, kind: "attachment" }}
        canEdit={canEdit}
        pasteEnabled={pasteEnabled}
        footer={
          <RemovedAttachments
            issueKey={issueKey}
            busy={removal.busy}
            onRestore={removal.handleRestore}
          />
        }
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
      </FileDropArea>
    </Panel>
  );
}
