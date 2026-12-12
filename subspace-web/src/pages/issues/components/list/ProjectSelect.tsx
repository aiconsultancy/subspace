import { NativeSelect } from "@/components/ui/input.tsx";
import type { Project } from "@/integrations/projects/types.ts";

export interface ProjectSelectProps {
  readonly projects: readonly Project[];
  /** The open project; null when the URL names one the list lacks. */
  readonly current: string | null;
  readonly className?: string;
  readonly onSelect: (key: string) => void;
}

/** Chooses the project whose work the page lists. */
export function ProjectSelect({
  projects,
  current,
  className,
  onSelect,
}: ProjectSelectProps) {
  return (
    <NativeSelect
      className={className}
      aria-label="Project"
      value={current ?? ""}
      onChange={(event) => {
        onSelect(event.target.value);
      }}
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
    </NativeSelect>
  );
}
