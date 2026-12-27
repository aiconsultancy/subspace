import { Link } from "@tanstack/react-router";
import { cn } from "cn";

import { useProjectEvidenceSupport } from "@/integrations/project-evidence/support.ts";
import {
  projectByKey,
  useProjectDirectory,
} from "@/integrations/projects/directory.ts";

const pages = [
  { label: "Overview", to: "/projects/$projectKey" },
  { label: "Issues", to: "/issues" },
  { label: "Decisions", to: "/decisions" },
  { label: "Documents", to: "/documents" },
  { label: "Evidence", to: "/project-evidence" },
  { label: "Settings", to: "/projects/$projectKey/settings" },
] as const;

export type ProjectHubPage = (typeof pages)[number]["label"];

/** Issues, Documents and Evidence cannot open an archived project. */
const activeOnly: ReadonlySet<ProjectHubPage> = new Set([
  "Issues",
  "Documents",
  "Evidence",
]);

export interface ProjectHubTabsProps {
  /** The one project the page shows; none when it shows several. */
  readonly projectKey: string | null | undefined;
  readonly current: ProjectHubPage;
}

/** Links between the pages about one project. */
export function ProjectHubTabs({ projectKey, current }: ProjectHubTabsProps) {
  const hasEvidence = useProjectEvidenceSupport();
  const { data: projects = [] } = useProjectDirectory();
  const project = projectByKey(projects, projectKey ?? "");

  if (project === undefined) return null;

  const shown = pages.filter(
    ({ label }) =>
      (label !== "Evidence" || hasEvidence) &&
      !(project.archived && activeOnly.has(label)),
  );

  return (
    <nav aria-label={`${project.name} pages`} className="flex flex-wrap gap-1">
      {shown.map(({ label, to }) => (
        <Link
          key={label}
          to={to}
          params={{ projectKey: project.key }}
          search={to.startsWith("/projects/") ? {} : { project: project.key }}
          activeOptions={{ exact: true }}
          aria-current={label === current ? "page" : undefined}
          className={cn(
            "inline-flex h-8 items-center rounded-md px-2.5 text-[13px] font-semibold focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-ring",
            label === current
              ? "bg-select text-strong ring-1 ring-line ring-inset"
              : "text-muted-foreground hover:bg-hair hover:text-foreground",
          )}
        >
          {label}
        </Link>
      ))}
    </nav>
  );
}
