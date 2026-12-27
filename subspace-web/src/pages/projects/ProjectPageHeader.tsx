import { PageHeader } from "@/components/patterns/PageHeader.tsx";

import { ProjectHubTabs } from "./ProjectHubTabs.tsx";

import type { PageHeaderProps } from "@/components/patterns/PageHeader.tsx";
import type { ProjectHubTabsProps } from "./ProjectHubTabs.tsx";

/**
 * The `PageHeader` of a page that can show one project: while it does, a
 * row of tabs links the project's other pages.
 */
export function ProjectPageHeader({
  projectKey,
  current,
  title,
  description,
  actions,
  width = "wide",
}: Omit<PageHeaderProps, "tabs"> & ProjectHubTabsProps) {
  return (
    <PageHeader
      title={title}
      description={description}
      actions={actions}
      width={width}
      tabs={<ProjectHubTabs projectKey={projectKey} current={current} />}
    />
  );
}
