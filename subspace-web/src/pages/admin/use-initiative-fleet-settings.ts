import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";

import { useServices } from "@/app/services-context.ts";
import { useShownFleets } from "@/integrations/fleets/shown-fleets.ts";
import { initiativeKeys } from "@/integrations/initiatives/keys.ts";
import {
  initiativeRepositoriesQuery,
  removeInitiativeRepository,
  setInitiativeFleets,
  setInitiativeRepository,
} from "@/integrations/initiatives/repositories.ts";
import { refreshInitiativeSettings } from "@/integrations/initiatives/settings.ts";
import { toApiError } from "@/lib/api/errors.ts";
import { writeProblem } from "@/lib/api/messages.ts";

import type { InitiativeDetail } from "@/integrations/initiatives/types.ts";

type Change =
  | { fleetIds: string[]; version: number }
  | { repository: string; enable: boolean }
  | { repository: string; remove: true; version: number };

export function useInitiativeFleetSettings(initiative: InitiativeDetail) {
  const { api } = useServices();
  const client = useQueryClient();
  const catalogue = useQuery(initiativeRepositoriesQuery(api, initiative.id));

  const [draft, setDraft] = useState<{
    fleetIds: string[];
    version: number;
  } | null>(null);

  const [name, setName] = useState("");
  const direct = initiative.fleetIds ?? [];
  const selected = draft?.fleetIds ?? direct;
  // One that is assigned stays in the list, so that it can be taken away.
  const fleets = useShownFleets([...direct, ...selected]);
  const repository = name.trim().toLowerCase();
  const editable = !initiative.archived && !initiative.ancestorArchived;

  const write = useMutation({
    mutationFn: async (change: Change) => {
      const version = catalogue.data?.version ?? initiative.version;

      if ("fleetIds" in change)
        return setInitiativeFleets(
          api,
          initiative.id,
          change.version,
          change.fleetIds,
        );

      if ("remove" in change)
        return removeInitiativeRepository(
          api,
          initiative.id,
          change.version,
          change.repository,
        );

      return setInitiativeRepository(api, initiative.id, {
        version,
        repository: change.repository,
        fleetCheckoutEnabled: change.enable,
      });
    },
    onSuccess: async (_result, change) => {
      await refreshInitiativeSettings(
        client,
        initiative.id,
        "repository" in change,
      );

      if ("fleetIds" in change) setDraft(null);

      if ("repository" in change && change.repository === repository)
        setName("");
    },
    onError: async () => {
      await client.invalidateQueries({ queryKey: initiativeKeys.all });
    },
  });

  const busy = write.isPending || !editable || catalogue.data === undefined;

  function selectFleet(fleetId: string, checked: boolean) {
    setDraft({
      fleetIds: checked
        ? [...selected, fleetId]
        : selected.filter((id) => id !== fleetId),
      version: draft?.version ?? initiative.version,
    });
  }

  const error = write.error && toApiError(write.error);

  const stale =
    error?.kind === "versionConflict" &&
    draft !== null &&
    draft.version !== initiative.version;

  function reviewFleetDraft() {
    if (draft) setDraft({ ...draft, version: initiative.version });
    write.reset();
  }

  return {
    fleets,
    catalogue,
    draft,
    direct,
    selected,
    repository,
    busy,
    name,
    setName,
    write,
    selectFleet,
    stale,
    reviewFleetDraft,
    errorText: error
      ? (error.problem?.detail ??
        writeProblem(error, "save initiative settings"))
      : null,
  };
}
