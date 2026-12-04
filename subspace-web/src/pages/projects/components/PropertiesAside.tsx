import { Link } from "@tanstack/react-router";

import { DateText } from "@/components/patterns/DateText.tsx";
import { PersonChip } from "@/components/patterns/PersonChip.tsx";
import { Priority } from "@/components/patterns/Priority.tsx";
import { StatusLozenge } from "@/components/patterns/StatusLozenge.tsx";

import { LatestUpdate } from "./LatestUpdate.tsx";
import { textLinkClass } from "./panel.ts";

import type { Project } from "@/integrations/projects/types.ts";
import type { ProjectProgress } from "@/integrations/projects/project-types.ts";
import type { LatestUpdateProps } from "./LatestUpdate.tsx";

export interface PropertiesAsideProps {
  readonly project: Project;
  /** The initiative's name; the row is left out when it is unknown. */
  readonly initiativeName: string | undefined;
  /** Undefined while loading; null when the counts failed. */
  readonly progress: ProjectProgress | null | undefined;
  readonly latest: LatestUpdateProps;
}

function issuesText(progress: ProjectProgress | null | undefined) {
  if (progress === undefined) return "…";

  return progress === null ? "—" : `${progress.done} of ${progress.total} done`;
}

const term = "text-muted-foreground";

/** The project's properties and its latest update, beside the overview. */
export function PropertiesAside({
  project,
  initiativeName,
  progress,
  latest,
}: PropertiesAsideProps) {
  return (
    <aside
      aria-label="Project properties"
      className="rounded-lg border border-line bg-background p-4 sm:p-6 min-[981px]:sticky min-[981px]:top-20"
    >
      <h3 className="mb-3 text-heading font-semibold text-strong">
        Properties
      </h3>
      <dl className="grid grid-cols-[110px_minmax(0,1fr)] items-center gap-x-3 gap-y-2.5 text-[13px]">
        <dt className={term}>Status</dt>
        <dd>
          <StatusLozenge kind="project" value={project.status} />
        </dd>
        <dt className={term}>Health</dt>
        <dd>
          {project.health === null ? (
            "No update"
          ) : (
            <StatusLozenge kind="health" value={project.health} />
          )}
        </dd>
        <dt className={term}>Priority</dt>
        <dd>
          <Priority priority={project.priority} showLabel />
        </dd>
        <dt className={term}>Lead</dt>
        <dd>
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
        </dd>
        <dt className={term}>Start</dt>
        <dd>
          <DateText value={project.startDate} />
        </dd>
        <dt className={term}>Target</dt>
        <dd>
          <DateText value={project.targetDate} />
        </dd>
        <dt className={term}>Issues</dt>
        <dd>{issuesText(progress)}</dd>
        {initiativeName === undefined ||
        project.initiativeId === null ? null : (
          <>
            <dt className={term}>Initiative</dt>
            <dd>
              <Link
                to="/projects"
                search={{ initiative: project.initiativeId }}
                className={textLinkClass}
              >
                {initiativeName}
              </Link>
            </dd>
          </>
        )}
      </dl>
      <LatestUpdate update={latest.update} failed={latest.failed} />
    </aside>
  );
}
