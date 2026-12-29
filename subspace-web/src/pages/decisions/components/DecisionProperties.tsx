import { useRef } from "react";

import { RecordProperties } from "@/components/patterns/RecordProperties.tsx";

import { LifecycleControls } from "./LifecycleControls.tsx";
import { LinkedIssues } from "./LinkedIssues.tsx";
import { PropertyList } from "./PropertyList.tsx";

import type { LifecycleControlsProps } from "./LifecycleControls.tsx";

export type DecisionPropertiesProps = Omit<LifecycleControlsProps, "heading">;

/** The aside: properties, lifecycle actions and linked issues. */
export function DecisionProperties({
  decision,
  reference,
  projectName,
  announce,
  reread,
  reload,
  onWithdrawn,
}: DecisionPropertiesProps) {
  const heading = useRef<HTMLHeadingElement>(null);

  return (
    <RecordProperties
      label="Decision properties"
      summary={decision.assignee?.displayName ?? "Unassigned"}
      headingRef={heading}
    >
      <PropertyList decision={decision} />
      <LifecycleControls
        decision={decision}
        reference={reference}
        projectName={projectName}
        heading={heading}
        announce={announce}
        reread={reread}
        reload={reload}
        onWithdrawn={onWithdrawn}
      />
      <LinkedIssues decision={decision} />
    </RecordProperties>
  );
}
