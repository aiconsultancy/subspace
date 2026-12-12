import { ToggleTabs } from "@/components/patterns/ToggleTabs.tsx";

import type { IssueLayout } from "@/lib/issue-layout.ts";

const layouts = [
  { id: "list", label: "List" },
  { id: "board", label: "Board" },
] as const;

export interface LayoutSwitchProps {
  readonly current: IssueLayout;
  readonly onSelect: (layout: IssueLayout) => void;
}

/** List | Board for the project issues page. */
export function LayoutSwitch({ current, onSelect }: LayoutSwitchProps) {
  return (
    <ToggleTabs
      label="Layout"
      items={layouts}
      current={current}
      onSelect={onSelect}
    />
  );
}
