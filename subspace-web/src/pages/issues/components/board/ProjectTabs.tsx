import { ToggleTabs } from "@/components/patterns/ToggleTabs.tsx";
import { ProjectViewTabs } from "@/pages/issues/components/list/ProjectViewTabs.tsx";

import type { IssueLayout } from "@/lib/issue-layout.ts";
import type { IssueView } from "@/pages/issues/query.ts";

const layouts = [
  { id: "list", label: "List" },
  { id: "board", label: "Board" },
] as const;

export interface ProjectTabsProps {
  readonly view: IssueView;
  readonly onViewChange: (view: IssueView) => void;
  readonly layout: IssueLayout;
  readonly canUseBoard: boolean;
  readonly onLayoutChange: (layout: IssueLayout) => void;
}

/** The project issues toolbar's left side: Active, Backlog, All, then List | Board. */
export function ProjectTabs({
  view,
  onViewChange,
  layout,
  canUseBoard,
  onLayoutChange,
}: ProjectTabsProps) {
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
      <ProjectViewTabs current={view} onSelect={onViewChange} />
      {canUseBoard ? (
        <ToggleTabs
          label="Layout"
          items={layouts}
          current={layout}
          onSelect={onLayoutChange}
        />
      ) : null}
    </div>
  );
}
