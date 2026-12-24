import { Panel } from "@/components/patterns/Panel.tsx";
import { RefreshNotice } from "@/components/patterns/RefreshNotice.tsx";
import { Button } from "@/components/ui/button.tsx";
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
 * Editors always see the panel and can add files, retry failed uploads
 * and restore removed files. Viewers see the panel unless a successful
 * read finds no files.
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

  if (!canEdit && attachments.isSuccess && items.length === 0) return null;

  return (
    <Panel
      title="Attachments"
      count={items.length > 0 ? String(items.length) : undefined}
    >
      <RefreshNotice failed={attachments.isRefetchError} />
      <div
        className="flex flex-wrap items-center gap-2"
        hidden={!attachments.isPending && !attachments.isError}
      >
        <output className="text-sm text-muted-foreground empty:hidden">
          {attachments.isPending ? "Loading attachments…" : null}
          {attachments.isLoadingError ? "Attachments did not load." : null}
        </output>
        {attachments.isError ? (
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={attachments.isFetching}
            onClick={() => {
              void attachments.refetch();
            }}
          >
            Retry
          </Button>
        ) : null}
      </div>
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
