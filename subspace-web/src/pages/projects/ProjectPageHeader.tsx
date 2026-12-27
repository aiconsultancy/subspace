import { Link } from "@tanstack/react-router";

import { tabClass } from "@/components/patterns/classes.ts";
import { PageHeader } from "@/components/patterns/PageHeader.tsx";
import { useProjectEvidenceSupport } from "@/integrations/project-evidence/support.ts";

import type { PageHeaderProps } from "@/components/patterns/PageHeader.tsx";
import type { Project } from "@/integrations/projects/types.ts";

/** A project's pages, with what each needs from the project and the API. */
const pages = [
  {
    label: "Overview",
    to: "/projects/$projectKey",
    opensArchived: true,
    needsEvidence: false,
  },
  {
    label: "Issues",
    to: "/issues",
    opensArchived: false,
    needsEvidence: false,
  },
  {
    label: "Decisions",
    to: "/decisions",
    opensArchived: true,
    needsEvidence: false,
  },
  {
    label: "Documents",
    to: "/documents",
    opensArchived: false,
    needsEvidence: false,
  },
  {
    label: "Evidence",
    to: "/project-evidence",
    opensArchived: false,
    needsEvidence: true,
  },
  {
    label: "Settings",
    to: "/projects/$projectKey/settings",
    opensArchived: true,
    needsEvidence: false,
  },
] as const;

/** What the tabs need to know about their project. */
export type HubProject = Pick<Project, "archived" | "key" | "name">;

export interface ProjectPageHeaderProps extends Omit<PageHeaderProps, "tabs"> {
  /** The one project the page shows; none while it shows several or knows none. */
  readonly project: HubProject | null | undefined;
  readonly current: (typeof pages)[number]["label"];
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

  const shown = pages.filter(
    ({ opensArchived, needsEvidence }) =>
      (opensArchived || project?.archived !== true) &&
      (hasEvidence || !needsEvidence),
  );

  const tabs = project ? (
    <nav aria-label={`${project.name} pages`} className="flex flex-wrap gap-1">
      {shown.map(({ label, to }) => (
        <Link
          key={label}
          to={to}
          params={{ projectKey: project.key }}
          search={to.startsWith("/projects/") ? {} : { project: project.key }}
          activeOptions={{ exact: true }}
          aria-current={label === current ? "page" : undefined}
          className={`${tabClass(label === current)} h-8`}
        >
          {label}
        </Link>
      ))}
    </nav>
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
