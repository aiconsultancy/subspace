import { Link } from "@tanstack/react-router";

import { DateText } from "@/components/patterns/DateText.tsx";
import { PersonChip } from "@/components/patterns/PersonChip.tsx";
import { Priority } from "@/components/patterns/Priority.tsx";
import { StatusLozenge } from "@/components/patterns/StatusLozenge.tsx";

import { IssuesCell } from "./IssuesCell.tsx";

import type { Project } from "@/integrations/projects/types.ts";
import type { RowProgress } from "./IssuesCell.tsx";

export interface ProjectsTableProps {
  readonly projects: readonly Project[];
  /** The initiative's name, when known. */
  readonly initiativeName: (initiativeId: string | null) => string | undefined;
  readonly progress: (projectKey: string) => RowProgress;
}

const headings = [
  "Project",
  "Initiative",
  "Status",
  "Health",
  "Priority",
  "Lead",
  "Start",
  "Target",
  "Issues",
] as const;

const cell = "border-t border-line px-3 py-2.5 align-middle";

/**
 * The projects table of the projects list and the initiative page: one row
 * per project, with its status, health, priority, lead, dates and issue
 * progress. It scrolls sideways inside its own focusable region.
 */
export function ProjectsTable({
  projects,
  initiativeName,
  progress,
}: ProjectsTableProps) {
  return (
    <section
      aria-label="Projects"
      // A scrolling region the keyboard can reach, so arrow keys scroll the
      // Table sideways (WCAG 2.1.1); jsx-a11y does not know scroll regions.
      // oxlint-disable-next-line jsx-a11y/no-noninteractive-tabindex
      tabIndex={0}
      className="overflow-x-auto rounded-lg border border-line bg-background focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-ring"
    >
      <table className="w-full min-w-[720px] border-collapse text-left">
        <thead>
          <tr>
            {headings.map((heading) => (
              <th
                key={heading}
                scope="col"
                className="px-3 py-2.5 text-xs font-semibold tracking-wider whitespace-nowrap text-muted-foreground uppercase"
              >
                {heading}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {projects.map((project) => (
            <tr key={project.id}>
              <td className={cell}>
                <Link
                  to="/projects/$projectKey"
                  params={{ projectKey: project.key }}
                  className="rounded-sm font-semibold text-strong hover:underline focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-ring"
                >
                  {project.name}
                </Link>{" "}
                <span className="text-xs text-muted-foreground">
                  {project.key}
                </span>
              </td>
              <td className={cell}>
                {initiativeName(project.initiativeId) ?? "—"}
              </td>
              <td className={cell}>
                <StatusLozenge kind="project" value={project.status} />
              </td>
              <td className={`${cell} whitespace-nowrap`}>
                {project.health === null ? (
                  <span className="text-muted-foreground">No update</span>
                ) : (
                  <StatusLozenge kind="health" value={project.health} />
                )}
              </td>
              <td className={`${cell} whitespace-nowrap`}>
                <Priority priority={project.priority} />
              </td>
              <td className={cell}>
                {project.leadName === null ? (
                  "—"
                ) : (
                  <PersonChip
                    person={{
                      name: project.leadName,
                      former: !project.leadAvailable,
                    }}
                  />
                )}
              </td>
              <td className={`${cell} whitespace-nowrap`}>
                <DateText value={project.startDate} />
              </td>
              <td className={`${cell} whitespace-nowrap`}>
                <DateText value={project.targetDate} />
              </td>
              <td className={`${cell} w-[190px]`}>
                <IssuesCell name={project.name} row={progress(project.key)} />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}
