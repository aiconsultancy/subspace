import { RefreshNotice } from "@/components/patterns/RefreshNotice.tsx";

import { DailyUpdates } from "./components/DailyUpdates.tsx";
import { InitiativeCrumbs } from "./components/InitiativeCrumbs.tsx";
import { RoleLine } from "./components/RoleLine.tsx";
import { InitiativeProjects } from "./InitiativeProjects.tsx";
import { OutsideInitiative } from "./OutsideInitiative.tsx";
import { InitiativeHeader } from "./initiative-settings/InitiativeHeader.tsx";

import type { InitiativeDetail } from "@/integrations/initiatives/types.ts";
import type { useInitiativePage } from "./use-initiative-page.ts";

export interface InitiativeContentProps {
  readonly initiative: InitiativeDetail;
  readonly page: ReturnType<typeof useInitiativePage>;
  /** Administrators see no role line or role suffixes. */
  readonly admin: boolean;
  readonly canManage: boolean;
}

/** The initiative overview and settings, with independent project and hierarchy reads. */
export function InitiativeContent({
  initiative,
  page,
  admin,
  canManage,
}: InitiativeContentProps) {
  const { nameOf } = page;

  return (
    <>
      <RefreshNotice failed={page.refreshFailed} />
      <InitiativeHeader
        initiative={initiative}
        admin={admin}
        canManage={canManage}
      />
      <InitiativeCrumbs initiative={initiative} nameOf={nameOf} />
      <OutsideInitiative initiativeId={initiative.id} />
      {admin ? null : <RoleLine initiative={initiative} nameOf={nameOf} />}
      <InitiativeProjects
        initiative={initiative}
        page={page}
        showRoles={!admin}
      />
      <DailyUpdates
        initiativeId={initiative.id}
        initiativeName={initiative.name}
      />
    </>
  );
}
