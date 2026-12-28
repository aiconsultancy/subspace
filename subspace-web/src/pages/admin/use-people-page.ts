import { useMemo, useRef, useState } from "react";

import { useAfterRosterChange } from "@/integrations/admin/mutations.ts";
import { awaitingAccess, buildInitiativeIndex } from "./roster.ts";

import { exportPeople } from "./export-people.ts";
import { useDismissedAccess } from "./use-dismissed-access.ts";
import { useAdminLists } from "./use-admin-lists.ts";
import { useDrawer } from "./use-drawer.ts";
import { sortByName } from "@/integrations/identity/identity.ts";

import type { GrantResult } from "./GrantDrawer.tsx";
import type { AdminInitiative, PersonRow } from "@/integrations/admin/types.ts";

const emptyInitiatives: readonly AdminInitiative[] = [];

function matches(person: PersonRow, text: string) {
  const wanted = text.trim().toLocaleLowerCase("en-GB");

  if (wanted === "") return true;

  return [person.displayName, person.username ?? "", person.email ?? ""]
    .join(" ")
    .toLocaleLowerCase("en-GB")
    .includes(wanted);
}

/** The People page's data, filters, drawers and what follows a change. */
export function usePeoplePage(
  projectId: string,
  canInspect: boolean,
  setProjectId: (id: string) => void,
) {
  const { identity, people, initiatives } = useAdminLists();
  const afterChange = useAfterRosterChange(identity.me.userId);
  const dismissed = useDismissedAccess();
  const [notice, setNotice] = useState<string | null>(null);
  const [filter, setFilter] = useState("");
  const grant = useDrawer<PersonRow | null>();
  const change = useDrawer<PersonRow>();
  const noticeRef = useRef<HTMLOutputElement>(null);

  const rows = people.data ?? [];
  const self = identity.me;

  const adminIds: ReadonlySet<string> = new Set(
    rows
      .filter(
        (person) =>
          person.isAdmin ?? (self.isAdmin && person.id === self.userId),
      )
      .map((person) => person.id),
  );

  const readOnlyAdminIds: ReadonlySet<string> = new Set(
    rows
      .filter(
        (person) =>
          person.isAdminForAllSignIns === true ||
          (self.isAdmin && person.id === self.userId),
      )
      .map((person) => person.id),
  );

  const initiativeList = initiatives.data ?? emptyInitiatives;

  const initiativeIndex = useMemo(
    () => buildInitiativeIndex(initiativeList),
    [initiativeList],
  );

  const waiting = awaitingAccess(rows, readOnlyAdminIds, dismissed.dismissed);

  return {
    loaded: people.data !== undefined && initiatives.data !== undefined,
    failure:
      (people.data === undefined ? people.error : null) ??
      (initiatives.data === undefined ? initiatives.error : null),
    refreshFailed: people.isRefetchError || initiatives.isRefetchError,
    rows,
    canInspect,
    scoped: self.initiativeAccessMode === "scoped",
    projectId,
    handleSelectProject: setProjectId,
    morePeople: people.hasNextPage,
    loadingMore: people.isFetchingNextPage,
    moreFailed: people.isFetchNextPageError,
    handleLoadMore: () => {
      void people.fetchNextPage({ cancelRefetch: false });
    },
    shown: rows.filter((person) => matches(person, filter)),
    candidates: rows.filter((person) => !readOnlyAdminIds.has(person.id)),
    initiatives: initiativeList,
    initiativeIndex,
    byName: sortByName(initiativeList),
    adminIds,
    readOnlyAdminIds,
    waiting,
    hidden:
      awaitingAccess(rows, readOnlyAdminIds, new Set()).length - waiting.length,
    dismissed,
    filter,
    setFilter,
    notice,
    noticeRef,
    grant: grant.state,
    change: change.state,
    handleRetry: () => {
      void people.refetch();
      void initiatives.refetch();
    },
    handleExport: () => {
      exportPeople(rows, initiativeIndex, adminIds);
    },
    handleGive: (person: PersonRow) => {
      if (identity.me.features.includes("projectMembershipRoles"))
        change.show(person);
      else grant.show(person);
    },
    /** Give access with the person still to choose. */
    handleGiveAnyone: () => {
      grant.show(null);
    },
    handleCloseGrant: () => {
      grant.hide();
    },
    handleChangeAccess: (person: PersonRow) => {
      change.show(person);
    },
    handleCloseChange: () => {
      // Removing a direct-only role can remove the button that opened the drawer.
      const mayLoseOpener = projectId !== "" && notice !== null;
      change.hide(mayLoseOpener ? noticeRef : null);
    },
    handleGranted: (result: GrantResult) => {
      setNotice(result.message);
      grant.hide(noticeRef);

      if (result.changed) afterChange(result.userId);
    },
    handleChanged: (userId: string, message: string) => {
      setNotice(message);
      afterChange(userId);
    },
    /** After a grant the opener may be gone: focus moves to the notice. */
    handleGrantClosed: grant.handleClosed,
    handleChangeClosed: change.handleClosed,
  };
}

export type PeoplePageState = ReturnType<typeof usePeoplePage>;
