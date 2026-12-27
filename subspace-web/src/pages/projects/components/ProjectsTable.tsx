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
  "px-3 py-2.5 align-middle @min-[880px]:border-t @min-[880px]:border-line @max-[880px]:p-0";

/**
 * The projects table of the projects list and the initiative page: one row
 * per project, with its status, health, priority, lead, dates and issue
 * progress. Where its region is too narrow for the columns, each row stacks
 * into a block instead, without the start date.
 */
export function ProjectsTable({
  projects,
  initiativeName,
  progress,
}: ProjectsTableProps) {
  return (
    <ScrollRegion
      label="Projects"
      className={`${panelFrameClass} @container overflow-x-auto`}
    >
      <table className="w-full border-collapse text-left @max-[880px]:block">
        <thead className="@max-[880px]:sr-only">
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
        <tbody className="@max-[880px]:block">
          {projects.map((project) => (
            <tr
              key={project.id}
              className="@max-[880px]:flex @max-[880px]:flex-wrap @max-[880px]:items-center @max-[880px]:gap-x-3 @max-[880px]:gap-y-2 @max-[880px]:border-t @max-[880px]:border-line @max-[880px]:px-4 @max-[880px]:py-3 @max-[880px]:first:border-t-0"
            >
              <td className={`${cell} @max-[880px]:w-full`}>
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
                className={`${cell} @max-[880px]:w-full @max-[880px]:text-[13px] @max-[880px]:text-muted-foreground`}
              >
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
              <td className={`${cell} whitespace-nowrap @max-[880px]:flex`}>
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
              <td className={`${cell} whitespace-nowrap @max-[880px]:hidden`}>
                <DateText value={project.startDate} />
              </td>
              <td
                className={`${cell} whitespace-nowrap @max-[880px]:text-[13px] @max-[880px]:text-muted-foreground @max-[880px]:before:content-['Target:_']`}
              >
                <DateText value={project.targetDate} />
              </td>
              <td className={`${cell} @min-[880px]:w-[190px]`}>
                <IssuesCell name={project.name} row={progress(project.key)} />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </ScrollRegion>
  );
}
