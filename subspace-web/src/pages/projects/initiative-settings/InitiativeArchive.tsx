import { useState } from "react";

import { ConfirmDialog } from "@/components/patterns/ConfirmDialog.tsx";
import { Panel } from "@/components/patterns/Panel.tsx";
import { Button } from "@/components/ui/button.tsx";
import { useInitiativeSettingsChange } from "@/integrations/initiatives/settings.ts";
import { toApiError } from "@/lib/api/errors.ts";
import { writeProblem } from "@/lib/api/messages.ts";

import type { Initiative } from "@/integrations/initiatives/types.ts";

export function InitiativeArchive({
  initiative,
}: {
  readonly initiative: Initiative;
}) {
  const [version, setVersion] = useState<number | null>(null);
  const write = useInitiativeSettingsChange(initiative.id);

  const action = initiative.archived
    ? "Restore initiative"
    : "Archive initiative";

  const description = initiative.archived
    ? "Restoring this initiative makes its branch available again. Initiatives archived separately stay archived."
    : "Archiving makes this branch read-only and discards unsaved settings. You can reopen it from Archived initiatives.";

  return (
    <Panel
      title={initiative.archived ? "Archived initiative" : "Archive"}
      headingLevel={2}
    >
      <p className="text-sm">{description}</p>
      {write.error ? (
        <p role="alert">
          {writeProblem(toApiError(write.error), "initiative")}
        </p>
      ) : null}
      <Button
        type="button"
        size="sm"
        variant="outline"
        className="self-start"
        disabled={write.isPending}
        onClick={() => {
          setVersion(initiative.version);
        }}
      >
        {action}
      </Button>
      <ConfirmDialog
        open={version !== null}
        question={`${action} ${initiative.name}?`}
        description={description}
        cancel="Cancel"
        confirm={action}
        onCancel={() => {
          setVersion(null);
        }}
        onConfirm={() => {
          if (version !== null)
            write.mutate({
              kind: initiative.archived ? "unarchive" : "archive",
              version,
            });
          setVersion(null);
        }}
      />
    </Panel>
  );
}
