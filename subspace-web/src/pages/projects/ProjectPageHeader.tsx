import { linkOptions } from "@tanstack/react-router";

import { PageHeader } from "@/components/patterns/PageHeader.tsx";
import { PageTabs } from "@/components/patterns/PageTabs.tsx";
import { useProjectEvidenceSupport } from "@/integrations/project-evidence/support.ts";

import type { PageHeaderProps } from "@/components/patterns/PageHeader.tsx";
import type { Project } from "@/integrations/projects/types.ts";

/**
 * A project's pages. An `activeOnly` page cannot open an archived project,
 * and `needsEvidence` waits for an API that has project evidence.
 */
function pagesOf(projectKey: string) {
  const params = { projectKey };
  const search = { project: projectKey };

  return [
    {
      label: "Overview",
      link: linkOptions({ to: "/projects/$projectKey", params }),
    },
    {
      label: "Issues",
      link: linkOptions({ to: "/issues", search }),
      activeOnly: true,
    },
    { label: "Decisions", link: linkOptions({ to: "/decisions", search }) },
    {
      label: "Documents",
      link: linkOptions({
        to: "/documents",
        search: { ...search, tab: undefined, q: undefined, cursor: undefined },
      }),
      activeOnly: true,
    },
    {
      label: "Evidence",
      link: linkOptions({ to: "/project-evidence", search }),
      activeOnly: true,
      needsEvidence: true,
    },
    {
      label: "Settings",
      link: linkOptions({ to: "/projects/$projectKey/settings", params }),
    },
  ] as const;
}

/** What the tabs need to know about their project. */
export type HubProject = Pick<Project, "archived" | "key" | "name">;

export interface ProjectPageHeaderProps extends Omit<PageHeaderProps, "tabs"> {
  /** The one project the page shows; none while it shows several or knows none. */
  readonly project: HubProject | null | undefined;
  readonly current: ReturnType<typeof pagesOf>[number]["label"];
}

/**
 * The `PageHeader` of a page that can show one project: while it does, a
 * row of tabs links the project's other pages.
 */
export function ProjectPageHeader({
  project,
  current,
  title,
  description,
  actions,
  width = "wide",
}: ProjectPageHeaderProps) {
  const hasEvidence = useProjectEvidenceSupport();

  const tabs = project ? (
    <PageTabs
      label={`${project.name} pages`}
      tabs={pagesOf(project.key).filter(
        (page) =>
          !("activeOnly" in page && project.archived) &&
          !("needsEvidence" in page && !hasEvidence),
      )}
      current={current}
    />
  ) : null;

  return (
    <PageHeader
      title={title}
      description={description}
      actions={actions}
      width={width}
      tabs={tabs}
    />
  );
}
