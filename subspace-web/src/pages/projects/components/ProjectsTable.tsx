import { panelFrameClass } from "@/components/patterns/classes.ts";
import { Link } from "@tanstack/react-router";

import { DateText } from "@/components/patterns/DateText.tsx";
import { PersonChip } from "@/components/patterns/PersonChip.tsx";
import { Priority } from "@/components/patterns/Priority.tsx";
import { StatusLozenge } from "@/components/patterns/StatusLozenge.tsx";

import { IssuesCell } from "./IssuesCell.tsx";
import { ProjectFact } from "./ProjectFact.tsx";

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

/**
 * The projects table of the projects list and the initiative page: one row
 * per project, with its status, health, priority, lead, dates and issue
 * progress. In a narrow panel each project is a block of labelled values,
 * so nothing scrolls sideways.
 */
export function ProjectsTable({
  projects,
  initiativeName,
  progress,
}: ProjectsTableProps) {
  return (
    <section aria-label="Projects" className={`${panelFrameClass} @container`}>
      <table className="w-full border-collapse text-left @max-5xl:block">
        <thead className="@max-5xl:hidden">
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
        <tbody className="@max-5xl:block">
          {projects.map((project) => (
            <tr
              key={project.id}
              className="@max-5xl:grid @max-5xl:grid-cols-[repeat(auto-fill,minmax(7.5rem,1fr))] @max-5xl:gap-x-4 @max-5xl:gap-y-3 @max-5xl:border-t @max-5xl:border-line @max-5xl:p-4 @max-5xl:first:border-t-0"
            >
              <td className="border-t border-line px-3 py-2.5 align-middle wrap-anywhere @max-5xl:col-span-full @max-5xl:border-t-0 @max-5xl:p-0 @5xl:min-w-32">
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
              <ProjectFact
                label="Initiative"
                className="wrap-anywhere @5xl:min-w-28"
              >
                {initiativeName(project.initiativeId) ?? "—"}
              </ProjectFact>
              <ProjectFact label="Status">
                <StatusLozenge kind="project" value={project.status} />
              </ProjectFact>
              <ProjectFact label="Health" className="whitespace-nowrap">
                {project.health === null ? (
                  <span className="text-muted-foreground">No update</span>
                ) : (
                  <StatusLozenge kind="health" value={project.health} />
                )}
              </ProjectFact>
              <ProjectFact label="Priority">
                <Priority priority={project.priority} />
              </ProjectFact>
              <ProjectFact label="Lead" className="@5xl:max-w-44">
                {project.leadName === null ? (
                  "—"
                ) : (
                  <span className="flex min-w-0">
                    <PersonChip
                      person={{
                        name: project.leadName,
                        former: !project.leadAvailable,
                      }}
                    />
                  </span>
                )}
              </ProjectFact>
              <ProjectFact label="Start" className="whitespace-nowrap">
                <DateText value={project.startDate} />
              </ProjectFact>
              <ProjectFact label="Target" className="whitespace-nowrap">
                <DateText value={project.targetDate} />
              </ProjectFact>
              <ProjectFact label="Issues" className="@max-5xl:col-span-2">
                <IssuesCell name={project.name} row={progress(project.key)} />
              </ProjectFact>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}
