import { useEffect, useState } from "react";

import { useServices } from "@/app/services-context.ts";
import { useInitiativeFleetChange } from "@/integrations/initiatives/fleet-settings.ts";
import { useInitiativeSettingsChange } from "@/integrations/initiatives/settings.ts";
import { useStakeholderChange } from "@/integrations/initiatives/stakeholders.ts";

import { InitiativeDraftContext } from "./initiative-draft-context.ts";

import type { ReactNode } from "react";
import type { InitiativeDrafts } from "./initiative-draft-context.ts";

/** Holds form inputs while the current initiative is re-read after an access change. */
export function InitiativeDraftScope({
  initiativeId,
  denied,
  archived,
  children,
}: {
  readonly initiativeId: string;
  readonly denied: boolean;
  readonly archived: boolean;
  readonly children: ReactNode;
}) {
  const { sessionResets } = useServices();
  const [drafts, setDrafts] = useState<InitiativeDrafts>({});

  // The editors may unmount during an access recheck. Keep their pending
  // writes and success callbacks alive for exactly as long as their inputs.
  const writes = {
    details: useInitiativeSettingsChange(initiativeId),
    owner: useInitiativeSettingsChange(initiativeId),
    channels: useInitiativeSettingsChange(initiativeId),
    stakeholder: useStakeholderChange(initiativeId),
    fleet: useInitiativeFleetChange(initiativeId, (change) => {
      setDrafts((current) => {
        if ("fleetIds" in change && current.fleets === change) {
          const next = { ...current };
          delete next.fleets;

          return next;
        }

        if ("input" in change && current.repository === change.input) {
          const next = { ...current };
          delete next.repository;

          return next;
        }

        return current;
      });
    }),
  };

  useEffect(
    () =>
      sessionResets.register(() => {
        setDrafts({});
      }),
    [sessionResets],
  );

  if (denied && Object.keys(drafts).length > 0) setDrafts({});
  else if (archived && Object.keys(drafts).some((area) => area !== "panel"))
    setDrafts(drafts.panel === undefined ? {} : { panel: drafts.panel });

  return (
    <InitiativeDraftContext value={{ drafts, setDrafts, writes }}>
      {children}
    </InitiativeDraftContext>
  );
}
