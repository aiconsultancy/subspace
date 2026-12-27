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
 * so nothing scrolls sideways. The table needs almost 1000 px; `6xl` is 72rem,
 * which is 1008 px at the app's 14 px root font size.
 */
export function ProjectsTable({
  projects,
  initiativeName,
  progress,
}: ProjectsTableProps) {
  return (
    <section aria-label="Projects" className={`${panelFrameClass} @container`}>
      <table className="w-full border-collapse text-left @max-6xl:block">
        <thead className="@max-6xl:hidden">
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
        <tbody className="@max-6xl:block">
          {projects.map((project) => (
            <tr
              key={project.id}
              className="border-t border-line @max-6xl:grid @max-6xl:grid-cols-[repeat(auto-fill,minmax(7.5rem,1fr))] @max-6xl:gap-x-4 @max-6xl:gap-y-3 @max-6xl:p-4 @max-6xl:first:border-t-0 @6xl:*:px-3 @6xl:*:py-2.5"
            >
              <td className="wrap-anywhere @max-6xl:col-span-full @6xl:min-w-44">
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
                className="wrap-anywhere @6xl:min-w-28"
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
              <ProjectFact label="Lead" className="wrap-anywhere @6xl:min-w-40">
                {project.leadName === null ? (
                  "—"
                ) : (
                  <span className="flex">
                    <PersonChip
                      person={{
                        name: project.leadName,
                        former: !project.leadAvailable,
                      }}
                      wrap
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
              <ProjectFact label="Issues" className="@max-6xl:col-span-2">
                <IssuesCell name={project.name} row={progress(project.key)} />
              </ProjectFact>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}
