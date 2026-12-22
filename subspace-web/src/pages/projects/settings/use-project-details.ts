import { useState } from "react";

import { splitFieldErrors, writeProblem } from "@/lib/api/messages.ts";
import { toApiError } from "@/lib/api/errors.ts";
import { useSettingsChange } from "@/integrations/projects/settings.ts";

import type { Project } from "@/integrations/projects/types.ts";

const fields = {
  name: "name",
  description: "description",
  leadId: "leadId",
  status: "status",
  priority: "priority",
  startDate: "startDate",
  targetDate: "targetDate",
} as const;

type Field = keyof typeof fields;

type Changes = Partial<Pick<Project, Field>>;

export function useProjectDetails(project: Project, editable: boolean) {
  const write = useSettingsChange(project.key);

  const [draft, setDraft] = useState<{
    version: number;
    changes: Changes;
  } | null>(null);

  const current = { ...project, ...draft?.changes };
  const error = write.error && toApiError(write.error);

  const errors: Partial<Record<Field, string>> = error
    ? splitFieldErrors(error, fields).fields
    : {};

  const stale = draft !== null && draft.version !== project.version;

  function edit(change: Changes) {
    write.reset();
    setDraft({
      version: draft?.version ?? project.version,
      changes: { ...draft?.changes, ...change },
    });
  }

  function save() {
    if (!editable || !draft || write.isPending || stale) return;
    write.mutate(
      {
        kind: "details",
        body: {
          ...draft.changes,
          name: current.name.trim(),
          version: draft.version,
        },
      },
      {
        onSuccess: () => {
          setDraft(null);
        },
      },
    );
  }

  return {
    write,
    draft,
    setDraft,
    current,
    error: error && writeProblem(error, "project"),
    errors,
    stale,
    edit,
    save,
    fields,
  };
}
