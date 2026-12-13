import { toast } from "sonner";

import { formatDate } from "@/lib/format/dates.ts";
import { Button } from "@/components/ui/button.tsx";

import type { ProjectAttachment } from "@/integrations/projects/types.ts";

export interface ProjectAttachmentActionsProps {
  readonly file: ProjectAttachment;
  /** Offers Delete, which `onDelete` confirms first. */
  readonly canDelete: boolean;
  readonly deleting: boolean;
  /** Takes the Delete button too, so focus can return to it. */
  readonly onDelete: (
    file: ProjectAttachment,
    opener: HTMLButtonElement,
  ) => void;
}

async function copyReference(file: ProjectAttachment) {
  try {
    await globalThis.navigator.clipboard.writeText(file.reference);
    toast.success(`Reference for ${file.fileName} copied.`);
  } catch {
    toast.error(`The reference could not be copied. It is ${file.reference}.`);
  }
}

/**
 * Under a project file's tile: Copy reference, for a chat with an agent,
 * and Delete for those who may change the project's files.
 */
export function ProjectAttachmentActions({
  file,
  canDelete,
  deleting,
  onDelete,
}: ProjectAttachmentActionsProps) {
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <p className="min-w-0 break-words text-xs text-muted-foreground">
        {file.uploadedBy.displayName} ·{" "}
        <time dateTime={file.createdAt}>{formatDate(file.createdAt)}</time>
      </p>
      <div className="flex flex-wrap gap-1">
        <Button
          variant="ghost"
          size="xs"
          aria-label={`Copy reference for ${file.fileName}`}
          onClick={() => {
            void copyReference(file);
          }}
        >
          Copy reference
        </Button>
        {canDelete ? (
          <Button
            variant="ghost"
            size="xs"
            disabled={deleting}
            aria-label={`Delete ${file.fileName}`}
            onClick={(event) => {
              onDelete(file, event.currentTarget);
            }}
          >
            Delete
          </Button>
        ) : null}
      </div>
    </div>
  );
}
