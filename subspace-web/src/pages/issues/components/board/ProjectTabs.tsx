import { ProjectViewTabs } from "@/pages/issues/components/list/ProjectViewTabs.tsx";

import { LayoutSwitch } from "./LayoutSwitch.tsx";

import type { IssueLayout } from "@/lib/issue-layout.ts";
import type { IssueView } from "@/pages/issues/query.ts";

export interface ProjectTabsProps {
  readonly view: IssueView;
  readonly layout: IssueLayout;
  readonly onLayoutChange: (layout: IssueLayout) => void;
}

/** The project issues toolbar's left side: Active, Backlog, All, then List | Board. */
export function ProjectTabs({
  view,
  layout,
  onLayoutChange,
}: ProjectTabsProps) {
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
      <ProjectViewTabs current={view} />
      <LayoutSwitch current={layout} onSelect={onLayoutChange} />
    </div>
  );
}
