import { Panel } from "@/components/patterns/Panel.tsx";

import { EstimateEditor } from "./EstimateEditor.tsx";
import { names } from "./estimate-labels.ts";

import type { Project } from "@/integrations/projects/types.ts";

export function EstimateSettings({
  project,
  editable,
}: {
  readonly project: Project;
  readonly editable: boolean;
}) {
  return (
    <Panel title="Issue estimates" headingLevel={2}>
      {editable && !project.archived ? (
        <EstimateEditor key={project.id} project={project} />
      ) : (
        <p>{names[project.estimateScale]}</p>
      )}
    </Panel>
  );
}
