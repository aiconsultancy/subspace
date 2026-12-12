import { useRef, useState } from "react";
import { toast } from "sonner";

import { useServices } from "@/app/services-context.ts";
import { useDeleteProjectAttachment } from "@/integrations/projects/mutations.ts";
import { toApiError } from "@/lib/api/errors.ts";
import { writeProblem } from "@/lib/api/messages.ts";

import type { ProjectAttachment } from "@/integrations/projects/types.ts";
import type { RefObject } from "react";

interface Question {
  readonly file: ProjectAttachment;
  /** The Delete button that asked, where focus returns. */
  readonly opener: HTMLButtonElement;
}

/**
 * Deleting a project's file: `handleAsk` opens the question for a file,
 * `handleConfirm` deletes it for good, keeping the question open until the
 * write settles, and says how it went; `handleCancel` keeps it. A result
 * from an ended session says nothing. `handleClosed` returns focus to the
 * button that asked, or to the files themselves once that file is deleted
 * or its button cannot take focus.
 */
export function useProjectAttachmentDeletion(
  projectKey: string,
  files: RefObject<HTMLElement | null>,
) {
  const { sessionResets } = useServices();
  const remove = useDeleteProjectAttachment(projectKey);
  const [asking, setAsking] = useState<Question | null>(null);

  const closing = useRef<{
    opener: HTMLButtonElement;
    deleted: boolean;
  } | null>(null);

  const close = (question: Question, deleted: boolean) => {
    closing.current = { opener: question.opener, deleted };
    setAsking((current) => (current === question ? null : current));
  };

  const confirm = async (question: Question) => {
    const scope = sessionResets.scope();
    const { file } = question;

    const failure = await remove
      .mutateAsync(file.id)
      .then(() => null)
      .catch((error: unknown) => toApiError(error));

    close(question, failure === null);

    if (!scope.current) return;

    if (failure === null) toast.success(`${file.fileName} deleted.`);
    else
      toast.error(
        `${file.fileName} was not deleted. ${writeProblem(failure, "file")}`,
      );
  };

  return {
    asking: asking?.file ?? null,
    pending: remove.isPending,
    handleAsk: (file: ProjectAttachment, opener: HTMLButtonElement) => {
      setAsking({ file, opener });
    },
    handleCancel: () => {
      if (asking !== null) close(asking, false);
    },
    handleConfirm: () => {
      if (asking !== null) void confirm(asking);
    },
    handleClosed: (event: Event) => {
      event.preventDefault();
      const closed = closing.current;
      closing.current = null;

      const back =
        closed !== null &&
        !closed.deleted &&
        closed.opener.isConnected &&
        !closed.opener.disabled
          ? closed.opener
          : files.current;

      back?.focus();
    },
  };
}
