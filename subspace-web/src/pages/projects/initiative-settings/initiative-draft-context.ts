import { createContext, use } from "react";

import type { Dispatch, SetStateAction } from "react";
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
  editingStakeholder?: Stakeholder | "new";
  stakeholderInputs?: StakeholderInputs;
}

export const InitiativeDraftContext = createContext<{
  drafts: InitiativeDrafts;
  setDrafts: Dispatch<SetStateAction<InitiativeDrafts>>;
} | null>(null);

export function useInitiativeSetting<Area extends keyof InitiativeDrafts>(
  area: Area,
) {
  const context = use(InitiativeDraftContext);

  if (!context) throw new Error("Initiative settings need a draft scope.");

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
