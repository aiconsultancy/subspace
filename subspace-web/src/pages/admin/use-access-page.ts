import { useNavigate, useSearch } from "@tanstack/react-router";

import { useRosterRefresh } from "@/integrations/admin/mutations.ts";
import {
  useAdminInitiatives,
  useAdminLiveRefresh,
  usePeople,
} from "@/integrations/admin/queries.ts";
import { initiativeTree, treeOrder } from "@/integrations/admin/roster.ts";
import { useIdentity } from "@/integrations/identity/queries.ts";
import { useProjectDirectory } from "@/integrations/projects/queries.ts";

import { useAccessRosters } from "./use-access-rosters.ts";
import { useAccessWrite } from "./use-access-write.ts";
import { useDrawer } from "./use-drawer.ts";

import type { GrantPerson, GrantResult } from "./GrantDrawer.tsx";
import type { InheritedMember } from "@/integrations/admin/roster.ts";

const collator = new Intl.Collator("en-GB", { sensitivity: "base" });

/** The Initiatives and access page: the selection, its roster and the writes. */
export function useAccessPage() {
  const search = useSearch({ from: "/_shell/admin/access" });
  const navigate = useNavigate();
  const identity = useIdentity();
  const refreshRoster = useRosterRefresh();
  const initiatives = useAdminInitiatives();
  const projects = useProjectDirectory();
  const people = usePeople(identity.contractSupported);
  const writes = useAccessWrite(identity.me.userId);
  const grant = useDrawer<GrantPerson | null>();

  useAdminLiveRefresh();

  const list = initiatives.data ?? [];
  const tree = initiativeTree(list);

  const selected =
    list.find((item) => item.id === search.initiative) ??
    treeOrder(tree)[0] ??
    null;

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
        .toSorted((a, b) => collator.compare(a, b))
        .join(", "),
    handleSelect: (id: string) => {
      writes.setNotice(null);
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

      grant.show(person);
    },
    handleCloseGrant: () => {
      grant.hide();
    },
    handleGranted: (result: GrantResult) => {
      writes.setNotice({ tone: "success", text: result.message });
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
