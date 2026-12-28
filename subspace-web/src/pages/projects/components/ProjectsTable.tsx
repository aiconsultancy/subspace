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

/** The columns, some with a least width, which holds ordinary words. */
const columns: readonly {
  readonly heading: string;
  readonly className?: string;
}[] = [
  { heading: "Project", className: "min-w-44" },
  { heading: "Initiative", className: "min-w-38" },
  { heading: "Status" },
  { heading: "Health" },
  { heading: "Priority" },
  { heading: "Lead", className: "min-w-40" },
  { heading: "Start" },
  { heading: "Target" },
  { heading: "Issues", className: "min-w-32" },
];

const cell =
  "border-t border-line px-3 py-2.5 align-middle stacked:border-t-0 stacked:p-0";

/**
 * The projects table of the projects list and the initiative page: one row
 * per project, with its status, health, priority, lead, dates and issue
 * progress. Where its region is too narrow for the columns, each row stacks
 * into a block instead. The start date then shows to screen readers only, so
 * that every cell keeps its column. A word longer than its column's least width
 * breaks, so no name makes the table wider than its region.
 */
export function ProjectsTable({
  projects,
  initiativeName,
  progress,
}: ProjectsTableProps) {
  return (
    <ScrollRegion
      label="Projects"
      className={`${panelFrameClass} @container/projects-table relative overflow-x-auto`}
    >
      <table className="w-full border-collapse text-left stacked:block">
        <thead className="stacked:sr-only">
          <tr>
            {columns.map(({ heading, className = "" }) => (
              <th
                key={heading}
                scope="col"
                className={`px-3 py-2.5 text-xs font-semibold tracking-wider whitespace-nowrap text-muted-foreground uppercase ${className}`}
              >
                {heading}
              </th>
            ))}
          </tr>
        </thead>
        <tbody className="stacked:block">
          {projects.map((project) => (
            <tr
              key={project.id}
              className="stacked:flex stacked:flex-wrap stacked:items-center stacked:gap-x-3 stacked:gap-y-2 stacked:border-t stacked:border-line stacked:px-4 stacked:py-3 stacked:first:border-t-0"
            >
              <td className={`${cell} wrap-anywhere stacked:w-full`}>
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
                className={`${cell} wrap-anywhere stacked:w-full stacked:text-[13px] stacked:text-muted-foreground`}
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
              <td className={`${cell} whitespace-nowrap stacked:flex`}>
                <Priority priority={project.priority} />
              </td>
              <td className={cell}>
                {project.leadName === null ? (
                  <span className="text-muted-foreground">No lead</span>
                ) : (
                  <PersonChip
                    person={{
                      name: project.leadName,
                      former: !project.leadAvailable,
                    }}
                  />
                )}
              </td>
              <td className={`${cell} whitespace-nowrap stacked:sr-only`}>
                <DateText value={project.startDate} />
              </td>
              <td
                className={`${cell} whitespace-nowrap stacked:text-[13px] stacked:whitespace-normal stacked:text-muted-foreground stacked:before:content-['Target:_']`}
              >
                <DateText value={project.targetDate} />
              </td>
              <td className={cell}>
                <IssuesCell name={project.name} row={progress(project.key)} />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </ScrollRegion>
  );
}
