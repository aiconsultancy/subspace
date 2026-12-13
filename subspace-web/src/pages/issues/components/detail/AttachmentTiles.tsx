import { FileTiles } from "@/components/content/index.ts";
import { Button } from "@/components/ui/button.tsx";
import {
  issueFile,
  linkedFileReason,
  removability,
} from "@/pages/issues/components/issue-files.ts";

import type { Attachment } from "@/integrations/issues/types.ts";

export interface AttachmentTilesProps {
  readonly items: readonly Attachment[];
  /** The person may remove files. */
  readonly canEdit: boolean;
  /** A removal or restore is on its way. */
  readonly busy: boolean;
  readonly onRemove: (file: Attachment) => void;
}

/**
 * The issue's files as tiles. For people who may edit the issue, each has
 * Remove under it, or why it stays while something links to it.
 */
export function AttachmentTiles({
  items,
  canEdit,
  busy,
  onRemove,
}: AttachmentTilesProps) {
  const actionFor = (file: Attachment) => {
    const state = removability(file);

    if (state === "linked")
      return (
        <p className="text-xs text-muted-foreground">{linkedFileReason}</p>
      );

    if (state !== "removable") return null;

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
      tiles={items.map((file) => ({
        file: issueFile(file),
        action: canEdit ? actionFor(file) : undefined,
      }))}
    />
  );
}
