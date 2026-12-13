import { NativeSelect } from "@/components/ui/input.tsx";
import {
  allProjects,
  rememberProject,
} from "@/integrations/projects/selection.ts";

import type { Project } from "@/integrations/projects/types.ts";
import type { LoadedProjectSelection } from "@/integrations/projects/selection.ts";

export interface ProjectSelectProps {
  readonly selection:
    | LoadedProjectSelection
    | { readonly status: "all"; readonly projects: readonly Project[] };
  readonly allowAll?: boolean;
  readonly className?: string;
  readonly onSelect: (key: string) => void;
}

/** Chooses the project whose work the page lists. */
export function ProjectSelect({
  selection,
  allowAll = false,
  className,
  onSelect,
}: ProjectSelectProps) {
  const current = selection.status === "selected" ? selection.project.key : "";
  const value = selection.status === "all" ? allProjects : current;

  return (
    <NativeSelect
      className={className}
      aria-label="Project"
      value={value}
      onChange={(event) => {
        const key = event.target.value;

        rememberProject(key);
        onSelect(key);
      }}
    >
      {value === "" ? (
        <option value="" disabled hidden>
          Choose a project
        </option>
      ) : null}
      {allowAll ? <option value={allProjects}>All projects</option> : null}
      {selection.projects.map((project) => (
        <option key={project.key} value={project.key}>
          {`${project.key} · ${project.name}`}
        </option>
      ))}
    </NativeSelect>
  );
}
