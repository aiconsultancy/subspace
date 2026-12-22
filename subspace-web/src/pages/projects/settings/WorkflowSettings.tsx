import { useState } from "react";

import { Callout } from "@/components/patterns/Callout.tsx";
import { Panel } from "@/components/patterns/Panel.tsx";
import { toApiError } from "@/lib/api/errors.ts";
import { useSettingsChange } from "@/integrations/projects/settings.ts";
import { writeProblem } from "@/lib/api/messages.ts";

import { WorkflowEditor } from "./WorkflowEditor.tsx";

import type { Edit } from "./workflow-edit.ts";
import type { Project } from "@/integrations/projects/types.ts";

export function WorkflowSettings({
  project,
  editable,
}: {
  readonly project: Project;
  readonly editable: boolean;
}) {
  const write = useSettingsChange(project.key);
  const [edit, setEdit] = useState<Edit | null>(null);

  return (
    <Panel title="Issue workflow" headingLevel={2}>
      <p className="text-sm text-muted-foreground">
        New issues start in the default state. Keep at least one state of each
        type.
      </p>
      <WorkflowEditor
        key={project.version}
        project={project}
        editable={editable}
        edit={edit}
        write={write}
        onChange={setEdit}
      />
      {write.error ? (
        <Callout tone="error">
          {writeProblem(toApiError(write.error), "workflow")}
        </Callout>
      ) : null}
      {write.isSuccess ? <output>Workflow saved.</output> : null}
    </Panel>
  );
}
