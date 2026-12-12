import { NativeSelect } from "@/components/ui/input.tsx";
import { rememberProject } from "@/integrations/projects/selection.ts";

import type { LoadedProjectSelection } from "@/integrations/projects/selection.ts";

export interface ProjectSelectProps {
  readonly selection: LoadedProjectSelection;
  readonly className?: string;
  readonly onSelect: (key: string) => void;
}

/** Chooses the project whose work the page lists. */
export function ProjectSelect({
  selection,
  className,
  onSelect,
}: ProjectSelectProps) {
  const current = selection.status === "selected" ? selection.project.key : "";

  return (
    <NativeSelect
      className={className}
      aria-label="Project"
      value={current}
      onChange={(event) => {
        const key = event.target.value;

        rememberProject(key);
        onSelect(key);
      }}
    >
      {current === "" ? (
        <option value="" disabled hidden>
          Choose a project
        </option>
      ) : null}
      {selection.projects.map((project) => (
        <option key={project.key} value={project.key}>
          {`${project.key} · ${project.name}`}
        </option>
      ))}
    </NativeSelect>
  );
}
