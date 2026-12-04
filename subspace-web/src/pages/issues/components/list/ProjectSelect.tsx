import { selectClass } from "@/pages/issues/components/fields.ts";

import type { Project } from "@/integrations/projects/types.ts";

export interface ProjectSelectProps {
  readonly projects: readonly Project[];
  /** The open project; null when the URL names one the list lacks. */
  readonly current: string | null;
  readonly onSelect: (key: string) => void;
}

/** Chooses the project whose issues the page lists. */
export function ProjectSelect({
  projects,
  current,
  onSelect,
}: ProjectSelectProps) {
  return (
    <select
      id="issues-project"
      aria-label="Project"
      value={current ?? ""}
      onChange={(event) => {
        onSelect(event.target.value);
      }}
      className={selectClass}
    >
      {current === null ? (
        <option value="" disabled hidden>
          Choose a project
        </option>
      ) : null}
      {projects.map((project) => (
        <option key={project.key} value={project.key}>
          {`${project.key} · ${project.name}`}
        </option>
      ))}
    </select>
  );
}
