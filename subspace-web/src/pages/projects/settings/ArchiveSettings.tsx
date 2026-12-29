import { useState } from "react";

import { ConfirmDialog } from "@/components/patterns/ConfirmDialog.tsx";
import { Panel } from "@/components/patterns/Panel.tsx";
import { Button } from "@/components/ui/button.tsx";
import { useSettingsChange } from "@/integrations/projects/settings.ts";
import { toApiError } from "@/lib/api/errors.ts";
import { writeProblem } from "@/lib/api/messages.ts";

import type { Project } from "@/integrations/projects/types.ts";

export function ArchiveSettings({
  project,
  allowed,
}: {
  readonly project: Project;
  readonly allowed: boolean;
}) {
  const write = useSettingsChange(project.key);
  const [version, setVersion] = useState<number | null>(null);
  const action = project.archived ? "Restore project" : "Archive project";

  const description = project.archived
    ? "This project is archived. Restore it to make it active again."
    : "Archiving makes this project read-only and discards unsaved edits. You can restore it from Archived projects.";

  return (
    <Panel
      title={project.archived ? "Archived project" : "Archive"}
      headingLevel={2}
    >
      <p className="text-sm">{description}</p>
      {write.error ? (
        <p role="alert">{writeProblem(toApiError(write.error), "project")}</p>
      ) : null}
      {allowed ? (
        <Button
          size="sm"
          variant={project.archived ? "default" : "outline"}
          className="self-start"
          disabled={write.isPending}
          onClick={() => {
            setVersion(project.version);
          }}
        >
          {action}
        </Button>
      ) : null}
      <ConfirmDialog
        open={version !== null && allowed}
        question={`${action} ${project.key}?`}
        description={description}
        cancel="Cancel"
        confirm={action}
        onCancel={() => {
          setVersion(null);
        }}
        onConfirm={() => {
          if (version !== null)
            write.mutate({
              kind: project.archived ? "unarchive" : "archive",
              version,
            });
          setVersion(null);
        }}
      />
    </Panel>
  );
}
