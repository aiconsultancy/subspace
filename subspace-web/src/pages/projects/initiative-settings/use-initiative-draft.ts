import { useState } from "react";

import { useInitiativeSettingsChange } from "@/integrations/initiatives/settings.ts";
import { toApiError } from "@/lib/api/errors.ts";
import { writeProblem } from "@/lib/api/messages.ts";

import type { SettingsChange } from "@/integrations/initiatives/settings.ts";
import type { Initiative } from "@/integrations/initiatives/types.ts";

export function useInitiativeDraft<T extends object>(initiative: Initiative) {
  const write = useInitiativeSettingsChange(initiative.id);

  const [draft, setDraft] = useState<{ version: number; values: T } | null>(
    null,
  );

  const stale = draft !== null && draft.version !== initiative.version;
  const error = write.error && toApiError(write.error);
  const conflict = error?.kind === "versionConflict";

  function edit(values: T) {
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
        setDraft(null);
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
      setDraft(null);
      write.reset();
    },
  };
}
