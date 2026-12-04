import { useIdentity } from "@/integrations/identity/queries.ts";
import { useInitiatives } from "@/integrations/initiatives/queries.ts";
import { useProjectDirectory } from "@/integrations/projects/directory.ts";

import { listNames } from "./initiative-view.ts";
import { useProjectRows } from "./use-project-rows.ts";
import { useTabTitle } from "./use-tab-title.ts";

/**
 * What `/projects` reads: the project directory (archived projects are not
 * rows), initiative names, each row's progress, and whether the person
 * sees only their initiatives' projects.
 */
export function useProjectList(tabTitle: string) {
  const identity = useIdentity();
  const directory = useProjectDirectory();
  const initiatives = useInitiatives();

  const projects = (directory.data ?? []).filter(
    (project) => !project.archived,
  );

  const rowProgress = useProjectRows(projects);

  useTabTitle("/_shell/projects/", tabTitle, "Projects");

  const scoped =
    identity.contractSupported && identity.me.initiativeAccessMode === "scoped";

  const names = new Map(
    (initiatives.data ?? []).map((initiative) => [
      initiative.id,
      initiative.name,
    ]),
  );

  const yours = identity.initiatives.map((initiative) => initiative.name);

  return {
    scoped,
    projects,
    rowProgress,
    directory,
    loading: directory.data === undefined || initiatives.isPending,
    initiativeName: (id: string | null) =>
      id === null ? undefined : names.get(id),
    /** "You see the projects of …", for members in scoped mode; null otherwise. */
    scopeNote:
      scoped && !identity.me.isAdmin && yours.length > 0
        ? `You see the projects of ${listNames(yours)}, ${
            yours.length === 1
              ? "the initiative you are assigned to."
              : "the initiatives you are assigned to."
          }`
        : null,
  };
}
