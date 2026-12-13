import { AttachmentDropZone } from "./AttachmentDropZone.tsx";
import { UploadList } from "./UploadList.tsx";

import type { UploadEntry } from "./upload-entry.ts";

export interface NewIssueFilesProps {
  readonly entries: readonly UploadEntry[];
  /** A file is being dragged over the form. */
  readonly dragging: boolean;
  readonly onFiles: (files: readonly File[]) => void;
  readonly onRemove: (id: number) => void;
  /** The issue is being created: the files can no longer change. */
  readonly locked: boolean;
}

/**
 * The New issue form's files: Add files and the files chosen so far, each
 * with Remove, or why it will not be added. They are sent once the issue
 * is created, and show their progress on its page.
 */
export function NewIssueFiles({
  entries,
  dragging,
  onFiles,
  onRemove,
  locked,
}: NewIssueFilesProps) {
  return (
    <section aria-labelledby="new-issue-files" className="flex flex-col gap-2">
      <h3 id="new-issue-files" className="text-[13px] font-semibold">
        Files
      </h3>
      <UploadList
        label="Files to add"
        entries={entries}
        onDismiss={onRemove}
        disabled={locked}
      />
      <AttachmentDropZone
        dragging={dragging}
        onFiles={onFiles}
        disabled={locked}
      />
    </section>
  );
}
