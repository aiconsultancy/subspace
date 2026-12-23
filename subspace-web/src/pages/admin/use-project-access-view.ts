import { useProjectRoster } from "@/integrations/admin/queries.ts";
import { sortByName } from "@/integrations/identity/identity.ts";
import { useProjectDirectory } from "@/integrations/projects/directory.ts";

import { projectAccess } from "./project-access.ts";

import type { PeoplePageState } from "./use-people-page.ts";

/** Project selection, membership sources and the active text filter on People. */
export function useProjectAccessView(page: PeoplePageState) {
  const { scoped, canInspect, initiativeIndex, rows, projectId } = page;
  const directory = useProjectDirectory();

  const projects = canInspect
    ? sortByName(
        (directory.data ?? []).filter(
          (project) =>
            project.access?.canManageMembers === true || project.archived,
        ),
      )
    : [];

  const selected = projects.find((project) => project.id === projectId);

  const chain = selected?.initiativeId
    ? initiativeIndex.chainOf(selected.initiativeId)
    : [];

  // The access directory excludes saved grants on unplaced projects.
  // Read their removal-only roster separately, never as active scoped access.
  const unplaced = selected?.initiativeId === null;
  const roster = useProjectRoster(unplaced ? selected.id : "");

  const saved = new Map(
    roster.data?.members.map((member) => [member.userId, member.role]),
  );

  const incomplete =
    selected !== undefined &&
    (unplaced
      ? !roster.data
      : chain.at(-1)?.parentId !== null ||
        rows.some(
          (person) =>
            !person.projectMemberships || !person.initiativeMemberships,
        ));

  const access =
    selected && !incomplete
      ? new Map(
          rows.flatMap((person) => {
            const direct = unplaced
              ? saved.get(person.id)
              : person.projectMemberships?.find(
                  (item) => item.projectId === selected.id,
                )?.role;

            const role = projectAccess(person, direct, chain, scoped);

            return role ? [[person.id, role] as const] : [];
          }),
        )
      : null;

  const shown =
    access === null
      ? page.shown
      : page.shown.filter((person) => access.has(person.id));

  return {
    projects,
    selected,
    incomplete,
    access,
    shown,
    count: access?.size ?? rows.length,
    loading: unplaced && roster.isPending,
    refreshFailed:
      page.refreshFailed ||
      (canInspect && directory.isError) ||
      (unplaced && roster.isRefetchError),
  };
}
