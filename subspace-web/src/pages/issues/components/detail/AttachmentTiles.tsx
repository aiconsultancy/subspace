import { FileTiles } from "@/components/content/index.ts";
import { Button } from "@/components/ui/button.tsx";
import { issueFiles } from "@/pages/issues/components/issue-files.ts";

import { canRemove } from "./use-attachment-removal.ts";

import type { Attachment } from "@/integrations/issues/types.ts";

export interface AttachmentTilesProps {
  readonly items: readonly Attachment[];
  /** The person may remove files. */
  readonly canEdit: boolean;
  /** A removal or restore is on its way. */
  readonly busy: boolean;
  readonly onRemove: (file: Attachment) => void;
}

/** The issue's files as tiles, each with Remove under it where it may go. */
export function AttachmentTiles({
  items,
  canEdit,
  busy,
  onRemove,
}: AttachmentTilesProps) {
  const renderRemove = (index: number) => {
    const file = items[index];

    if (file === undefined || !canRemove(file)) return null;

    return (
      <Button
        variant="ghost"
        size="xs"
        className="self-start"
        disabled={busy}
        aria-label={`Remove ${file.fileName}`}
        onClick={() => {
          onRemove(file);
        }}
      >
        Remove
      </Button>
    );
  };

  return (
    <FileTiles
      label="Attachments"
      files={issueFiles(items)}
      renderAction={canEdit ? renderRemove : undefined}
    />
  );
}
