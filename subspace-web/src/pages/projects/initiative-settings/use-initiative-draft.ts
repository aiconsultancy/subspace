import { useInitiativeSettingsChange } from "@/integrations/initiatives/settings.ts";
import { toApiError } from "@/lib/api/errors.ts";
import { writeProblem } from "@/lib/api/messages.ts";

import { useInitiativeSetting } from "./initiative-draft-context.ts";
import { useInitiativeParentChoices } from "./use-initiative-parent-choices.ts";

import type {
  InitiativeEdits,
  VersionedDraft,
} from "./initiative-draft-context.ts";
import type { SettingsChange } from "@/integrations/initiatives/settings.ts";
import type {
  Initiative,
  InitiativeDetail,
} from "@/integrations/initiatives/types.ts";

export function useInitiativeDraft<Area extends keyof InitiativeEdits>(
  initiative: Initiative,
  area: Area,
) {
  const write = useInitiativeSettingsChange(initiative.id);
  const [forms, setForms] = useInitiativeSetting("forms");

  const draft: VersionedDraft<InitiativeEdits[Area]> | undefined =
    forms?.[area];

  function setDraft(next: VersionedDraft<InitiativeEdits[Area]> | undefined) {
    setForms((current) => ({ ...current, [area]: next }));
  }

  const stale = draft !== undefined && draft.version !== initiative.version;
  const error = write.error && toApiError(write.error);
  const conflict = error?.kind === "versionConflict";

  function edit(values: InitiativeEdits[Area]) {
    if (!conflict) write.reset();
    setDraft({
      version: draft?.version ?? initiative.version,
      values: { ...draft?.values, ...values },
    });
  }

  function save(change: (version: number) => SettingsChange) {
    if (!draft || write.isPending || stale || conflict) return;

    write.mutate(change(draft.version), {
      onSuccess: () => {
        setDraft(undefined);
      },
    });
  }

  return {
    values: draft?.values,
    pending: write.isPending,
    saved: write.isSuccess,
    conflict,
    denied: error?.kind === "forbidden" || error?.kind === "notFound",
    error: error && writeProblem(error, "initiative"),
    stale,
    edit,
    save,
    keep: () => {
      if (draft && stale) setDraft({ ...draft, version: initiative.version });
      write.reset();
    },
    discard: () => {
      setDraft(undefined);
      write.reset();
    },
  };
}

/** Details and the parent choices used to validate their hierarchy changes. */
export function useInitiativeDetailsDraft(initiative: InitiativeDetail) {
  const draft = useInitiativeDraft(initiative, "details");

  const current = { ...initiative, ...draft.values };

  const parentChoices = useInitiativeParentChoices(
    initiative,
    current.parentId,
  );

  return { draft, current, parentChoices };
}
