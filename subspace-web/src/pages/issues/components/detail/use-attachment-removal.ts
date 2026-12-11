import { toast } from "sonner";

import {
  useRemoveAttachment,
  useRestoreAttachment,
} from "@/integrations/issues/mutations.ts";
import { toApiError } from "@/lib/api/errors.ts";
import { writeProblem } from "@/lib/api/messages.ts";

import type { Attachment } from "@/integrations/issues/types.ts";

/** True unless the API says a file is in use or its issue is archived. */
export function canRemove(file: Attachment) {
  return file.removal === undefined || file.removal === "available";
}

function failure(file: Attachment, what: string, error: unknown) {
  toast.error(
    `${file.fileName} was not ${what}. ${writeProblem(toApiError(error), "file")}`,
  );
}

/**
 * Removing and restoring an issue's files. A removed file can be put back:
 * the toast that confirms a removal offers Undo, and the removed files
 * list offers Restore. Failures say why in a toast.
 */
export function useAttachmentRemoval(issueKey: string) {
  const remove = useRemoveAttachment(issueKey);
  const restore = useRestoreAttachment(issueKey);

  const restoreFile = async (file: Attachment) => {
    try {
      await restore.mutateAsync(file.mediaId);
      toast.success(`${file.fileName} is back.`);
    } catch (error) {
      failure(file, "restored", error);
    }
  };

  const removeFile = async (file: Attachment) => {
    try {
      await remove.mutateAsync(file.mediaId);
      toast.success(`${file.fileName} removed.`, {
        action: {
          label: "Undo",
          onClick: () => {
            void restoreFile(file);
          },
        },
      });
    } catch (error) {
      failure(file, "removed", error);
    }
  };

  return {
    handleRemove: (file: Attachment) => {
      void removeFile(file);
    },
    handleRestore: (file: Attachment) => {
      void restoreFile(file);
    },
    busy: remove.isPending || restore.isPending,
  };
}
