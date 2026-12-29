import { useServices } from "@/app/services-context.ts";
import { useShownFleets } from "@/integrations/fleets/shown-fleets.ts";
import { useInitiativeRepositories } from "@/integrations/initiatives/repositories.ts";
import { toApiError } from "@/lib/api/errors.ts";
import { writeProblem } from "@/lib/api/messages.ts";
import {
  useInitiativeSetting,
  useInitiativeWrites,
} from "@/pages/projects/initiative-settings/initiative-draft-context.ts";

import type { InitiativeDetail } from "@/integrations/initiatives/types.ts";

export function useInitiativeFleetSettings(initiative: InitiativeDetail) {
  const { api } = useServices();
  const catalogue = useInitiativeRepositories(api, initiative.id);

  const [draft, setDraft] = useInitiativeSetting("fleets");
  const [repositoryInput, setName] = useInitiativeSetting("repository");
  const name = repositoryInput ?? "";
  const direct = initiative.fleetIds ?? [];
  const selected = draft?.fleetIds ?? direct;
  // One that is assigned stays in the list, so that it can be taken away.
  const fleets = useShownFleets([...direct, ...selected]);
  const repository = name.trim().toLowerCase();
  const editable = !initiative.archived && !initiative.ancestorArchived;

  const write = useInitiativeWrites().fleet;
  const catalogueVersion = catalogue.data?.version ?? initiative.version;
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

  const stale = draft !== undefined && draft.version !== initiative.version;

  function reviewFleetDraft() {
    if (draft) setDraft({ ...draft, version: initiative.version });
    write.reset();
  }

  return {
    fleets,
    catalogue,
    catalogueVersion,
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
