import { useRef, useState } from "react";
import { toast } from "sonner";

import { useServices } from "@/app/services-context.ts";
import { useDeleteProjectAttachment } from "@/integrations/projects/mutations.ts";
import { toApiError } from "@/lib/api/errors.ts";
import { writeProblem } from "@/lib/api/messages.ts";

import type { ProjectAttachment } from "@/integrations/projects/types.ts";
import type { RefObject } from "react";

/**
 * Deleting a project's file: `ask` names the file to confirm, `confirm`
 * deletes it for good and says how it went, `cancel` keeps it. A result
 * from an ended session says nothing. When the question closes, focus goes
 * back to the button that asked it, or to the files themselves once the
 * file, and so that button, is gone.
 */
export function useProjectAttachmentDeletion(
  projectKey: string,
  files: RefObject<HTMLElement | null>,
) {
  const { sessionResets } = useServices();
  const remove = useDeleteProjectAttachment(projectKey);
  const [asking, setAsking] = useState<ProjectAttachment | null>(null);
  const opener = useRef<HTMLElement | null>(null);
  const deleted = useRef(false);

  const confirm = async (file: ProjectAttachment) => {
    const scope = sessionResets.scope();

    const failure = await remove
      .mutateAsync(file.id)
      .then(() => null)
      .catch((error: unknown) => toApiError(error));

    deleted.current = failure === null;
    setAsking(null);

    if (!scope.current) return;

    if (failure === null) toast.success(`${file.fileName} deleted.`);
    else
      toast.error(
        `${file.fileName} was not deleted. ${writeProblem(failure, "file")}`,
      );
  };

  return {
    asking,
    pending: remove.isPending,
    handleAsk: (file: ProjectAttachment) => {
      const { activeElement } = document;
      opener.current =
        activeElement instanceof HTMLElement ? activeElement : null;
      deleted.current = false;
      setAsking(file);
    },
    handleCancel: () => {
      setAsking(null);
    },
    handleClosed: (event: Event) => {
      event.preventDefault();
      const back = opener.current;
      (!deleted.current && back?.isConnected === true
        ? back
        : files.current
      )?.focus();
      opener.current = null;
    },
    confirm,
  };
}
