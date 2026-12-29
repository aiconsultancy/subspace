import { useParams, useSearch } from "@tanstack/react-router";

/** Only a path opens project tabs. On standalone lists a project is just a filter. */
export function useListProject() {
  const { projectKey } = useParams({ strict: false });
  const { project } = useSearch({ strict: false });

  return {
    inProject: projectKey !== undefined,
    requested: projectKey ?? project,
  };
}
