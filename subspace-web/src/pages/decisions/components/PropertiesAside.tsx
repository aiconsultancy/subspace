import { useRef } from "react";

import { panelClass } from "@/pages/decisions/field-styles.ts";

import { LifecycleControls } from "./LifecycleControls.tsx";
import { LinkedIssues } from "./LinkedIssues.tsx";
import { PropertyList } from "./PropertyList.tsx";

import type { LifecycleControlsProps } from "./LifecycleControls.tsx";

export type PropertiesAsideProps = Omit<LifecycleControlsProps, "heading">;

/** The aside: properties, lifecycle actions and linked issues. */
export function PropertiesAside({
  decision,
  reference,
  lifecycle,
  projectName,
  announce,
  reread,
  reload,
  onWithdrawn,
}: PropertiesAsideProps) {
  const heading = useRef<HTMLHeadingElement>(null);

  return (
    <aside
      aria-label="Decision properties"
      className={`${panelClass} min-[981px]:sticky min-[981px]:top-20`}
    >
      <h3
        ref={heading}
        tabIndex={-1}
        className="mb-3 rounded-sm text-heading font-semibold text-strong outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-solid focus-visible:outline-ring"
      >
        Properties
      </h3>
      <PropertyList decision={decision} lifecycle={lifecycle} />
      <LifecycleControls
        decision={decision}
        reference={reference}
        lifecycle={lifecycle}
        projectName={projectName}
        heading={heading}
        announce={announce}
        reread={reread}
        reload={reload}
        onWithdrawn={onWithdrawn}
      />
      <LinkedIssues decision={decision} />
    </aside>
  );
}
