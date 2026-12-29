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

  return [
    {
      label: "Overview",
      link: linkOptions({ to: "/projects/$projectKey", params }),
    },
    {
      label: "Issues",
      link: linkOptions({ to: "/projects/$projectKey/issues", params }),
      activeOnly: true,
    },
    {
      label: "Decisions",
      link: linkOptions({ to: "/projects/$projectKey/decisions", params }),
    },
    {
      label: "Documents",
      link: linkOptions({
        to: "/projects/$projectKey/documents",
        params,
      }),
      activeOnly: true,
    },
    {
      label: "Evidence",
      link: linkOptions({ to: "/projects/$projectKey/evidence", params }),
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
  /** The open project. Global pages leave this unset, even when filtered. */
  readonly project: HubProject | null | undefined;
  readonly current: ReturnType<typeof pagesOf>[number]["label"];
}

/** Shows project navigation only inside an open project. */
export function ProjectPageHeader({
  project,
  current,
  title,
  description,
  actions,
  width = "full",
}: ProjectPageHeaderProps) {
  const hasEvidence = useProjectEvidenceSupport();

  const identity = project ? `${project.key} · ${project.name}` : undefined;

  const tabs = project ? (
    <>
      <p className="mb-1 truncate text-[13px] font-medium min-[720px]:hidden">
        {identity}
      </p>
      <PageTabs
        label={`${project.name} pages`}
        tabs={pagesOf(project.key).filter(
          (page) =>
            !("activeOnly" in page && project.archived) &&
            !("needsEvidence" in page && !hasEvidence),
        )}
        current={current}
      />
    </>
  ) : null;

  return (
    <PageHeader
      title={title}
      description={
        current === "Overview" ? description : (identity ?? description)
      }
      actions={actions}
      width={width}
      tabs={tabs}
    />
  );
}
