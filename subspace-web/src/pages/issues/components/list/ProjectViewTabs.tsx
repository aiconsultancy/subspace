import { issueViewChoices } from "@/pages/issues/query.ts";
import { ToggleTabs } from "@/components/patterns/ToggleTabs.tsx";

import type { IssueView } from "@/pages/issues/query.ts";

interface ProjectViewTabsProps {
  readonly current: IssueView;
  readonly onSelect: (view: IssueView) => void;
}

/** Active, Backlog, Done and All: the project work views. */
export function ProjectViewTabs({ current, onSelect }: ProjectViewTabsProps) {
  return (
    <ToggleTabs
      label="Which issues"
      items={issueViewChoices}
      current={current}
      onSelect={onSelect}
    />
  );
}
