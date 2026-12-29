import { createContext, use } from "react";

import type { Dispatch, SetStateAction } from "react";
import type { useInitiativeFleetChange } from "@/integrations/initiatives/fleet-settings.ts";
import type { useInitiativeSettingsChange } from "@/integrations/initiatives/settings.ts";
import type { useStakeholderChange } from "@/integrations/initiatives/stakeholders.ts";
import type {
  InitiativeDetail,
  Stakeholder,
} from "@/integrations/initiatives/types.ts";

export interface InitiativeEdits {
  details: Partial<
    Pick<
      InitiativeDetail,
      "name" | "description" | "status" | "targetDate" | "parentId"
    >
  >;
  channels: { channels: string };
  owner: { ownerId: string };
}

type StakeholderInputs = Partial<
  Record<"name" | "role" | "slackHandle" | "teamsHandle" | "userId", string>
>;

export interface VersionedDraft<Values> {
  version: number;
  values: Values;
}

export type InitiativeFormDrafts = {
  [Area in keyof InitiativeEdits]?: VersionedDraft<InitiativeEdits[Area]>;
};

export interface InitiativeDrafts {
  forms?: InitiativeFormDrafts;
  panel?: { open: boolean; visited: boolean };
  fleets?: { fleetIds: string[]; version: number };
  repository?: string;
  repositoryRemoval?: { repository: string; version: number };
  editingStakeholder?: Stakeholder | "new";
  stakeholderInputs?: StakeholderInputs;
}

export const InitiativeDraftContext = createContext<{
  writes: Record<
    keyof InitiativeEdits,
    ReturnType<typeof useInitiativeSettingsChange>
  > & {
    stakeholder: ReturnType<typeof useStakeholderChange>;
    fleet: ReturnType<typeof useInitiativeFleetChange>;
  };
  drafts: InitiativeDrafts;
  setDrafts: Dispatch<SetStateAction<InitiativeDrafts>>;
} | null>(null);

function useDraftScope() {
  const context = use(InitiativeDraftContext);

  if (!context) throw new Error("Initiative settings need a draft scope.");

  return context;
}

export function useInitiativeWrites() {
  return useDraftScope().writes;
}

export function useInitiativeSetting<Area extends keyof InitiativeDrafts>(
  area: Area,
) {
  const context = useDraftScope();

  return [
    context.drafts[area],
    (value: SetStateAction<InitiativeDrafts[Area]>) => {
      context.setDrafts((drafts) => ({
        ...drafts,
        [area]: typeof value === "function" ? value(drafts[area]) : value,
      }));
    },
  ] as const;
}
