import { getRouteApi } from "@tanstack/react-router";

import { issueViewChoices } from "@/pages/issues/query.ts";

import { ToggleTabs } from "@/components/patterns/ToggleTabs.tsx";

import type { IssueView } from "@/pages/issues/query.ts";

const route = getRouteApi("/_shell/issues/");

/** Active, Backlog, All…: the project issues page's views, kept in the URL. */
export function ProjectViewTabs({ current }: { readonly current: IssueView }) {
  const navigate = route.useNavigate();

  return (
    <ToggleTabs
      label="Which issues"
      items={issueViewChoices}
      current={current}
      onSelect={(next) => {
        void navigate({ search: (previous) => ({ ...previous, view: next }) });
      }}
    />
  );
}
