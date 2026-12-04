import { useRef, useState } from "react";

import { useAfterRosterChange } from "@/integrations/admin/mutations.ts";
import {
  useAdminInitiatives,
  useAdminLiveRefresh,
  usePeople,
} from "@/integrations/admin/queries.ts";
import { awaitingAccess, rolesServed } from "@/integrations/admin/roster.ts";
import { useIdentity } from "@/integrations/identity/queries.ts";

import { exportPeople } from "./export-people.ts";
import { useDismissedAccess } from "./use-dismissed-access.ts";
import { useDrawer } from "./use-drawer.ts";

import type { GrantResult } from "./GrantDrawer.tsx";
import type { PersonRow } from "@/integrations/admin/types.ts";

const collator = new Intl.Collator("en-GB", { sensitivity: "base" });

function matches(person: PersonRow, text: string) {
  const wanted = text.trim().toLocaleLowerCase("en-GB");

  if (wanted === "") return true;

  return [person.displayName, person.username ?? "", person.email ?? ""]
    .join(" ")
    .toLocaleLowerCase("en-GB")
    .includes(wanted);
}

/** The People page's data, filters, drawers and what follows a change. */
export function usePeoplePage() {
  const identity = useIdentity();
  const people = usePeople(identity.contractSupported);
  const initiatives = useAdminInitiatives();
  const afterChange = useAfterRosterChange(identity.me.userId);
  const dismissed = useDismissedAccess();
  const [notice, setNotice] = useState<string | null>(null);
  const [filter, setFilter] = useState("");
  const grant = useDrawer<PersonRow>();
  const change = useDrawer<PersonRow>();
  const noticeRef = useRef<HTMLOutputElement>(null);

  useAdminLiveRefresh();

  // The API flags no administrators on these rows: only you are known.
  const adminIds: ReadonlySet<string> = new Set(
    identity.me.isAdmin ? [identity.me.userId] : [],
  );

  const rows = people.data ?? [];
  const initiativeList = initiatives.data ?? [];
  const waiting = awaitingAccess(rows, adminIds, dismissed.dismissed);

  return {
    loaded: people.data !== undefined && initiatives.data !== undefined,
    failure:
      (people.data === undefined ? people.error : null) ??
      (initiatives.data === undefined ? initiatives.error : null),
    refreshFailed: people.isRefetchError || initiatives.isRefetchError,
    rows,
    served: people.data !== undefined && rolesServed(rows),
    shown: rows.filter((person) => matches(person, filter)),
    candidates: rows.filter((person) => !adminIds.has(person.id)),
    initiatives: initiativeList,
    byName: initiativeList.toSorted((a, b) => collator.compare(a.name, b.name)),
    adminIds,
    waiting,
    hidden: awaitingAccess(rows, adminIds, new Set()).length - waiting.length,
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
      exportPeople(rows, initiativeList, adminIds);
    },
    handleGive: (person: PersonRow) => {
      grant.show(person);
    },
    handleCloseGrant: () => {
      grant.hide();
    },
    handleChangeAccess: (person: PersonRow) => {
      change.show(person);
    },
    handleCloseChange: () => {
      change.hide();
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
