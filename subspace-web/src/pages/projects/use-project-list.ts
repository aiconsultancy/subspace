import { useIdentity } from "@/integrations/identity/queries.ts";
import { useWorkDirectory } from "@/integrations/projects/work-directory.ts";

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
  const directory = useWorkDirectory();
  const { scope } = directory;

  const projects = (directory.data ?? []).filter(
    (project) => !project.archived,
  );

  const rowProgress = useProjectRows(projects);

  useTabTitle("/_shell/projects/", tabTitle, "Projects");

  const scoped = identity.me.initiativeAccessMode === "scoped";

  const names = new Map(
    scope.readableInitiatives?.map((initiative) => [
      initiative.id,
      initiative.name,
    ]),
  );

  const showMembership =
    scoped && !identity.me.isAdmin && identity.initiatives.length > 0;

  const yours = identity.initiatives.map((initiative) => initiative.name);

  const membershipNote = showMembership
    ? `You see the projects of ${listNames(yours)}, ${
        yours.length === 1
          ? "the initiative you are assigned to."
          : "the initiatives you are assigned to."
      }`
    : null;

  return {
    scoped,
    projects,
    rowProgress,
    directory,
    loading: directory.data === undefined || scope.pending,
    initiativeName: (id: string | null) =>
      id === null ? undefined : names.get(id),
    /** "You see the projects of …", for members in scoped mode; null otherwise. */
    scopeNote: scope.selected
      ? `Showing projects in ${scope.selected.name} and its sub-initiatives.`
      : membershipNote,
  };
}
