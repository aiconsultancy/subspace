import { toast } from "sonner";

import { useServices } from "@/app/services-context.ts";
import {
  useRemoveAttachment,
  useRestoreAttachment,
} from "@/integrations/issues/mutations.ts";
import { toApiError } from "@/lib/api/errors.ts";
import { writeProblem } from "@/lib/api/messages.ts";

import type { Attachment } from "@/integrations/issues/types.ts";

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
  const { sessionResets } = useServices();
  const remove = useRemoveAttachment(issueKey);
  const restore = useRestoreAttachment(issueKey);

  const changeFile = async (file: Attachment, action: "remove" | "restore") => {
    const scope = sessionResets.scope();
    const mutation = action === "remove" ? remove : restore;

    try {
      await mutation.mutateAsync(file.mediaId);
    } catch (error) {
      if (scope.current)
        failure(file, action === "remove" ? "removed" : "restored", error);

      return;
    }

    if (!scope.current) return;

    if (action === "restore") {
      toast.success(`${file.fileName} is back.`);

      return;
    }

    toast.success(`${file.fileName} removed.`, {
      action: {
        label: "Undo",
        onClick: () => {
          if (scope.current) void changeFile(file, "restore");
        },
      },
    });
  };

  return {
    handleRemove: (file: Attachment) => {
      void changeFile(file, "remove");
    },
    handleRestore: (file: Attachment) => {
      void changeFile(file, "restore");
    },
    busy: remove.isPending || restore.isPending,
  };
}
