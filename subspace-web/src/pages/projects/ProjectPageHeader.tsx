import { linkOptions } from "@tanstack/react-router";

import { OutsideInitiative } from "./OutsideInitiative.tsx";
import { PageHeader } from "@/components/patterns/PageHeader.tsx";
import { PageTabs } from "@/components/patterns/PageTabs.tsx";
import { useHubProject } from "./use-hub-project.ts";
import { useProjectEvidenceSupport } from "@/integrations/project-evidence/support.ts";

import type { PageHeaderProps } from "@/components/patterns/PageHeader.tsx";
import type { ProjectRead } from "./use-hub-project.ts";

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

export interface ProjectPageHeaderProps extends Omit<PageHeaderProps, "tabs"> {
  /** Overview and Settings also read the project directly. */
  readonly query?: ProjectRead;
  readonly current: ReturnType<typeof pagesOf>[number]["label"];
  /** Standalone work links can name a project while the rail keeps its scope. */
  readonly linkedInitiativeId?: string | null | undefined;
}

/** Shows project navigation only inside an open project. */
export function ProjectPageHeader({
  query,
  current,
  title,
  linkedInitiativeId,
  description,
  actions,
  width = "full",
}: ProjectPageHeaderProps) {
  const hasEvidence = useProjectEvidenceSupport();

  const { key, project, tabKey } = useHubProject(query);
  const identity = project ? `${project.key} · ${project.name}` : key;

  const tabs = tabKey ? (
    <PageTabs
      label={`${project?.name ?? tabKey} pages`}
      tabs={pagesOf(tabKey).filter(
        (page) =>
          !("activeOnly" in page && project?.archived) &&
          !("needsEvidence" in page && !hasEvidence),
      )}
      current={current}
      disabled={project === undefined}
    >
      <p className="mb-1 truncate text-[13px] font-medium min-[720px]:hidden">
        {identity}
      </p>
    </PageTabs>
  ) : null;

  return (
    <>
      <PageHeader
        title={title}
        description={
          current === "Overview" ? description : (identity ?? description)
        }
        actions={actions}
        width={width}
        tabs={tabs}
      />
      <OutsideInitiative
        initiativeId={project ? project.initiativeId : linkedInitiativeId}
      />
    </>
  );
}
