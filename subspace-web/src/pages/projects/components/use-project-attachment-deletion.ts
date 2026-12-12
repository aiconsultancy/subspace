import { useState } from "react";
import { toast } from "sonner";

import { useServices } from "@/app/services-context.ts";
import { useDeleteProjectAttachment } from "@/integrations/projects/mutations.ts";
import { toApiError } from "@/lib/api/errors.ts";
import { writeProblem } from "@/lib/api/messages.ts";

import type { ProjectAttachment } from "@/integrations/projects/types.ts";

/**
 * Deleting a project's file: `ask` names the file to confirm, `confirm`
 * deletes it for good and says how it went, `cancel` keeps it. A result
 * from an ended session says nothing.
 */
export function useProjectAttachmentDeletion(projectKey: string) {
  const { sessionResets } = useServices();
  const remove = useDeleteProjectAttachment(projectKey);
  const [asking, setAsking] = useState<ProjectAttachment | null>(null);

  const confirm = async (file: ProjectAttachment) => {
    const scope = sessionResets.scope();

    const failure = await remove
      .mutateAsync(file.id)
      .then(() => null)
      .catch((error: unknown) => toApiError(error));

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
    handleAsk: setAsking,
    handleCancel: () => {
      setAsking(null);
    },
    confirm,
  };
}
