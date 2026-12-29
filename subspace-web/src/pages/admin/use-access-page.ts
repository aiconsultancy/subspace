import { useNavigate, useSearch } from "@tanstack/react-router";

import { useRosterRefresh } from "@/integrations/admin/mutations.ts";
import { initiativeTree, treeOrder } from "./roster.ts";
import { useProjectDirectory } from "@/integrations/projects/directory.ts";

import { useAccessRosters } from "./use-access-rosters.ts";
import { useAccessWrite } from "./use-access-write.ts";
import { useAdminLists } from "./use-admin-lists.ts";
import { useDrawer } from "./use-drawer.ts";
import { compareNames } from "@/integrations/identity/identity.ts";

import type { GrantPerson, GrantResult } from "./GrantDrawer.tsx";
import type { InheritedMember } from "./roster.ts";

/** The Access page: the selection, its roster and the writes. */
export function useAccessPage() {
  const search = useSearch({ from: "/_shell/admin/access" });
  const navigate = useNavigate();
  const refreshRoster = useRosterRefresh();
  const { identity, people, initiatives } = useAdminLists();
  const projects = useProjectDirectory();
  const writes = useAccessWrite(identity.me.userId, search.initiative);
  const grant = useDrawer<GrantPerson | null>();

  const list = initiatives.data ?? [];
  const tree = initiativeTree(list);

  const selected =
    search.initiative === undefined
      ? (treeOrder(tree)[0] ?? null)
      : (list.find((item) => item.id === search.initiative) ?? null);

  const rosters = useAccessRosters(selected, list);
  const { roster, ancestors, rows } = rosters;
  // People to offer; the page works without them.
  const peopleList = people.data ?? [];

  function nameOf(userId: string) {
    const members = [roster, ...ancestors.map((item) => item.roster)].flatMap(
      (item) => item?.members ?? [],
    );

    return (
      peopleList.find((person) => person.id === userId)?.displayName ??
      list.find((item) => item.ownerId === userId)?.ownerName ??
      members.find((member) => member.userId === userId)?.displayName ??
      "Unknown"
    );
  }

  const taken = new Set([
    identity.me.userId,
    roster?.ownerId,
    ...(roster?.members ?? []).map((member) => member.userId),
    ...(rows?.owners ?? []).map((row) => row.userId),
  ]);

  return {
    initiatives,
    tree,
    selected,
    missingInitiative: search.initiative !== undefined && selected === null,
    canCreateInitiative: identity.me.kind === "human" && identity.me.isAdmin,
    parent: rosters.chain[1] ?? null,
    rosters,
    nameOf,
    ...writes,
    grant: grant.state,
    addable: peopleList.filter((person) => !taken.has(person.id)),
    projectNames: (initiativeId: string) =>
      (projects.data ?? [])
        .filter((project) => project.initiativeId === initiativeId)
        .map((project) => project.name)
        .toSorted(compareNames)
        .join(", "),
    handleSelect: (id: string) => {
      // It is open, though the address need not say so.
      if (id === selected?.id) return;

      writes.clearNotice();
      void navigate({
        to: "/admin/access",
        search: { initiative: id },
        replace: true,
      });
    },
    handleGive: (member: InheritedMember | null) => {
      const person =
        member === null
          ? null
          : (peopleList.find((item) => item.id === member.userId) ?? {
              id: member.userId,
              displayName: member.displayName,
            });

      writes.clearNotice();
      grant.show(person);
    },
    handleCloseGrant: () => {
      grant.hide();
    },
    handleGranted: (result: GrantResult) => {
      writes.say("success", result.message);
      grant.hide(writes.noticeRef);

      if (!result.changed) return;

      writes.afterChange(result.userId);
      refreshRoster(result.initiativeId);
    },
    /** The roster changed underneath the drawer: read it again, keeping it shown. */
    handleStale: refreshRoster,
    handleGrantClosed: grant.handleClosed,
  };
}

export type AccessPageState = ReturnType<typeof useAccessPage>;
