import { Panel } from "@/components/patterns/Panel.tsx";
import { humanise } from "@/lib/format/statuses.ts";

import { CycleEditor } from "./CycleEditor.tsx";
import { EstimateSettings } from "./EstimateSettings.tsx";

import type { Project } from "@/integrations/projects/types.ts";

function summary(settings: Project["cycleSettings"]) {
  const {
    enabled,
    lengthWeeks,
    startDay,
    cyclesAhead: count,
    carryOver,
  } = settings;

  return [
    enabled ? "On" : "Off",
    humanise(startDay),
    lengthWeeks === 1 ? "1 week" : `${lengthWeeks} weeks`,
    count === 1 ? "1 cycle ahead" : `${count} cycles ahead`,
    carryOver ? "Carry over unfinished issues" : "Release unfinished issues",
  ].join(" · ");
}

export function PlanningSettings({
  project,
  editable,
}: {
  readonly project: Project;
  readonly editable: boolean;
}) {
  return (
    <>
      <div id="estimates">
        <EstimateSettings project={project} editable={editable} />
      </div>
      {/* Older API responses can omit cycles. Keep estimates available on those servers. */}
      {"cycleSettings" in project ? (
        <Panel title="Issue cycles" headingLevel={2}>
          <p className="text-sm text-muted-foreground">
            Saved schedule · {summary(project.cycleSettings)}
          </p>
          {editable ? <CycleEditor project={project} /> : null}
        </Panel>
      ) : null}
    </>
  );
}
