import { useId } from "react";

import { Button } from "@/components/ui/button.tsx";
import { useRemovedAttachments } from "@/integrations/issues/queries.ts";
import { fileSummary } from "@/lib/files/file-kind.ts";

import type { Attachment } from "@/integrations/issues/types.ts";

export interface RemovedAttachmentsProps {
  readonly issueKey: string;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly buttonId: string | undefined;
  readonly busy: boolean;
  readonly onRestore: (file: Attachment) => void;
}

/** The files removed from the issue, read when shown, each with Restore. */
export function RemovedAttachments({
  issueKey,
  open,
  onOpenChange,
  buttonId,
  busy,
  onRestore,
}: RemovedAttachmentsProps) {
  const removed = useRemovedAttachments(issueKey, open);
  const listId = useId();
  const items = removed.data ?? [];

  return (
    <div className="flex flex-col gap-2">
      <Button
        id={buttonId}
        variant="ghost"
        size="xs"
        className="self-start"
        aria-expanded={open}
        aria-controls={listId}
        onClick={() => {
          onOpenChange(!open);
        }}
      >
        {open ? "Hide removed files" : "Show removed files"}
      </Button>
      {open ? (
        <div id={listId}>
          {removed.isPending ? (
            <p className="text-[13px] text-muted-foreground">
              Loading removed files…
            </p>
          ) : null}
          {removed.isError ? (
            <p className="text-[13px] text-danger">
              The removed files did not load. Hide them and try again.
            </p>
          ) : null}
          {removed.isSuccess && items.length === 0 ? (
            <p className="text-[13px] text-muted-foreground">
              No files have been removed.
            </p>
          ) : null}
          {items.length > 0 ? (
            <ul aria-label="Removed files" className="flex flex-col">
              {items.map((file) => (
                <li
                  key={file.mediaId}
                  className="flex items-center gap-3 border-t border-line py-2 first:border-t-0"
                >
                  <span className="min-w-0 flex-1 truncate text-[13px] text-strong">
                    {file.fileName}
                  </span>
                  <span className="text-xs text-muted-foreground">
                    {fileSummary(
                      file.contentType,
                      file.fileName,
                      file.sizeBytes,
                    )}
                  </span>
                  <Button
                    variant="outline"
                    size="xs"
                    disabled={busy}
                    aria-label={`Restore ${file.fileName}`}
                    onClick={() => {
                      onRestore(file);
                    }}
                  >
                    Restore
                  </Button>
                </li>
              ))}
            </ul>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
