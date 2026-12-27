import { panelFrameClass } from "@/components/patterns/classes.ts";
import { Link } from "@tanstack/react-router";

import { DateText } from "@/components/patterns/DateText.tsx";
import { PersonChip } from "@/components/patterns/PersonChip.tsx";
import { Priority } from "@/components/patterns/Priority.tsx";
import { ScrollRegion } from "@/components/patterns/ScrollRegion.tsx";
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

const cell =
  "px-3 py-2.5 align-middle @min-projects-table:border-t @min-projects-table:border-line @max-projects-table:p-0";

/**
 * The projects table of the projects list and the initiative page: one row
 * per project, with its status, health, priority, lead, dates and issue
 * progress. Where its region is too narrow for the columns, each row stacks
 * into a block instead. The start date then shows to screen readers only, so
 * that every cell keeps its column. The name columns have a least width, which
 * holds ordinary words, and a longer word breaks, so no name makes the table
 * wider than its region.
 */
export function ProjectsTable({
  projects,
  initiativeName,
  progress,
}: ProjectsTableProps) {
  return (
    <ScrollRegion
      label="Projects"
      className={`${panelFrameClass} @container relative overflow-x-auto`}
    >
      <table className="w-full border-collapse text-left @max-projects-table:block">
        <thead className="@max-projects-table:sr-only">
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
        <tbody className="@max-projects-table:block">
          {projects.map((project) => (
            <tr
              key={project.id}
              className="@max-projects-table:flex @max-projects-table:flex-wrap @max-projects-table:items-center @max-projects-table:gap-x-3 @max-projects-table:gap-y-2 @max-projects-table:border-t @max-projects-table:border-line @max-projects-table:px-4 @max-projects-table:py-3 @max-projects-table:first:border-t-0"
            >
              <td
                className={`${cell} wrap-anywhere @min-projects-table:min-w-44 @max-projects-table:w-full`}
              >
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
              <td
                className={`${cell} wrap-anywhere @min-projects-table:min-w-38 @max-projects-table:w-full @max-projects-table:text-[13px] @max-projects-table:text-muted-foreground`}
              >
                {project.initiativeId === null
                  ? "No initiative"
                  : (initiativeName(project.initiativeId) ??
                    "Initiative unavailable")}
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
              <td
                className={`${cell} whitespace-nowrap @max-projects-table:flex`}
              >
                <Priority priority={project.priority} />
              </td>
              <td className={`${cell} @min-projects-table:min-w-40`}>
                {project.leadName === null ? (
                  <span className="text-muted-foreground">No lead</span>
                ) : (
                  <PersonChip
                    person={{
                      name: project.leadName,
                      former: !project.leadAvailable,
                    }}
                    wrap
                  />
                )}
              </td>
              <td
                className={`${cell} whitespace-nowrap @max-projects-table:sr-only`}
              >
                <DateText value={project.startDate} />
              </td>
              <td
                className={`${cell} whitespace-nowrap @max-projects-table:text-[13px] @max-projects-table:text-muted-foreground @max-projects-table:before:content-['Target:_']`}
              >
                <DateText value={project.targetDate} />
              </td>
              <td className={`${cell} @min-projects-table:min-w-32`}>
                <IssuesCell name={project.name} row={progress(project.key)} />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </ScrollRegion>
  );
}
