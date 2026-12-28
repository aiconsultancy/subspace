import { Panel } from "@/components/patterns/Panel.tsx";
import { RefreshNotice } from "@/components/patterns/RefreshNotice.tsx";
import { Button } from "@/components/ui/button.tsx";

import { FileDropArea } from "@/pages/issues/components/files/FileDropArea.tsx";

import { AttachmentTiles } from "./AttachmentTiles.tsx";
import { RemovedAttachments } from "./RemovedAttachments.tsx";
import { useAttachmentRemoval } from "./use-attachment-removal.ts";
import { addIds, retryIds } from "./use-moving-focus.ts";

import type { ReactNode, RefObject } from "react";
import type { IssueAttachments } from "./use-issue-attachments.ts";

export interface AttachmentsPanelProps {
  readonly issueKey: string;
  readonly files: IssueAttachments;
  /** The person may add and remove files. */
  readonly canEdit: boolean;
  /** The file picker, which the Add row opens too. */
  readonly picker: RefObject<HTMLInputElement | null>;
  readonly note?: ReactNode;
}

/**
 * Editors can add files, retry failed uploads and restore removed files.
 * Without files, or while they first load, the Add row stands in for it.
 */
export function AttachmentsPanel({
  issueKey,
  files,
  canEdit,
  picker,
  note,
}: AttachmentsPanelProps) {
  const { attachments, uploads, view, removedOpen, handleRemovedOpen } = files;
  const removal = useAttachmentRemoval(issueKey);
  const items = attachments.data ?? [];

  const empty = view === "empty";
  const ids: Partial<typeof addIds> = empty ? {} : addIds;

  if (view === "loading" || (empty && !canEdit)) return null;

  return (
    <Panel
      title="Attachments"
      headingId={empty ? undefined : retryIds.files}
      count={items.length > 0 ? String(items.length) : undefined}
      hidden={empty}
    >
      <RefreshNotice failed={attachments.isRefetchError && !empty} />
      <div
        className="flex flex-wrap items-center gap-2"
        hidden={!attachments.isPending && !attachments.isError}
      >
        <output className="text-sm text-muted-foreground empty:hidden">
          {attachments.isPending ? "Loading attachments…" : null}
          {attachments.isLoadingError ? "Attachments did not load." : null}
        </output>
        {files.failed ? (
          <Button
            id={retryIds.button}
            type="button"
            size="sm"
            variant="outline"
            className="aria-disabled:opacity-50"
            aria-disabled={attachments.isFetching}
            onClick={files.handleRetry}
          >
            Retry
          </Button>
        ) : null}
      </div>
      <FileDropArea
        canEdit={canEdit}
        uploads={uploads}
        buttonId={ids.files}
        picker={picker}
        footer={
          <RemovedAttachments
            issueKey={issueKey}
            open={removedOpen}
            onOpenChange={handleRemovedOpen}
            buttonId={ids.removedFiles}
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
