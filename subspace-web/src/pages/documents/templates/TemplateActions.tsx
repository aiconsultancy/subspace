import { toast } from "sonner";

import { useServices } from "@/app/services-context.ts";
import { Button } from "@/components/ui/button.tsx";
import { useTemplateArchive } from "@/integrations/documents/templates.ts";
import { toApiError } from "@/lib/api/errors.ts";
import { writeProblem } from "@/lib/api/messages.ts";

import type { DocumentTemplateSummary } from "@/integrations/documents/types.ts";

interface TemplateActionsProps {
  readonly template: DocumentTemplateSummary;
  readonly onEdit: () => void;
  readonly onArchive: () => void;
}

/** What someone who manages a template can do with it. An archived one can only come back. */
export function TemplateActions({
  template,
  onEdit,
  onArchive,
}: TemplateActionsProps) {
  const { sessionResets } = useServices();
  const unarchive = useTemplateArchive("unarchive");
  const { id, title } = template;
  const archived = template.archivedAt !== null;

  const bringBack = async () => {
    const scope = sessionResets.scope();

    try {
      await unarchive.mutateAsync(id);
    } catch (error) {
      if (scope.current)
        toast.error(
          `“${title}” was not unarchived. ${writeProblem(toApiError(error), "template")}`,
        );
    }
  };

  return (
    <div className="flex">
      {archived ? null : (
        <Button
          size="sm"
          variant="ghost"
          aria-label={`Edit ${title}`}
          onClick={onEdit}
        >
          Edit
        </Button>
      )}
      {/* One button for both, so that it keeps the focus as it changes. */}
      <Button
        size="sm"
        variant="ghost"
        className="aria-disabled:opacity-50"
        aria-disabled={unarchive.isPending}
        aria-label={`${archived ? "Unarchive" : "Archive"} ${title}`}
        onClick={() => {
          if (unarchive.isPending) return;

          if (archived) void bringBack();
          else onArchive();
        }}
      >
        {archived ? "Unarchive" : "Archive"}
      </Button>
    </div>
  );
}
