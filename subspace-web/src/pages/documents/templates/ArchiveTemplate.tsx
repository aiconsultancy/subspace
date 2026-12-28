import { ConfirmDialog } from "@/components/patterns/ConfirmDialog.tsx";
import { useTemplateArchive } from "@/integrations/documents/templates.ts";
import { toApiError } from "@/lib/api/errors.ts";
import { writeProblem } from "@/lib/api/messages.ts";

import type { DocumentTemplateSummary } from "@/integrations/documents/types.ts";

interface ArchiveTemplateProps {
  readonly template: DocumentTemplateSummary;
  readonly onClose: () => void;
}

/** Asks before a template is archived. The question stays, busy, until the API has answered. */
export function ArchiveTemplate({ template, onClose }: ArchiveTemplateProps) {
  const archive = useTemplateArchive("archive");

  return (
    <ConfirmDialog
      open
      question={`Archive “${template.title}”?`}
      description="New documents can no longer start from it. Documents made from it stay as they are, and you can unarchive it later."
      cancel="Cancel"
      confirm="Archive template"
      busy={archive.isPending}
      onCancel={() => {
        if (!archive.isPending) onClose();
      }}
      onConfirm={(event) => {
        event.preventDefault();
        archive.mutate(template.id, { onSuccess: onClose });
      }}
    >
      {archive.error ? (
        <p role="alert" className="text-[13px] text-destructive">
          {writeProblem(toApiError(archive.error), "template")}
        </p>
      ) : null}
    </ConfirmDialog>
  );
}
