import { Link } from "@tanstack/react-router";

import { tabClass } from "@/components/patterns/classes.ts";
import { PageHeader } from "@/components/patterns/PageHeader.tsx";
import { useProjectEvidenceSupport } from "@/integrations/project-evidence/support.ts";

import type { PageHeaderProps } from "@/components/patterns/PageHeader.tsx";
import type { Project } from "@/integrations/projects/types.ts";

/**
 * A project's pages. An `activeOnly` page cannot open an archived project,
 * and `needsEvidence` waits for an API that has project evidence.
 */
const pages = [
  { label: "Overview", to: "/projects/$projectKey" },
  { label: "Issues", to: "/issues", activeOnly: true },
  { label: "Decisions", to: "/decisions" },
  { label: "Documents", to: "/documents", activeOnly: true },
  {
    label: "Evidence",
    to: "/project-evidence",
    activeOnly: true,
    needsEvidence: true,
  },
  { label: "Settings", to: "/projects/$projectKey/settings" },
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
    (page) =>
      !("activeOnly" in page && project?.archived) &&
      !("needsEvidence" in page && !hasEvidence),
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
          className={tabClass(label === current)}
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
