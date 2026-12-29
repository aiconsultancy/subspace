import { useState } from "react";

import { splitFieldErrors, writeProblem } from "@/lib/api/messages.ts";
import { toApiError } from "@/lib/api/errors.ts";
import { useSettingsChange } from "@/integrations/projects/settings.ts";

import type { Project } from "@/integrations/projects/types.ts";

const fields = [
  "name",
  "description",
  "leadId",
  "status",
  "priority",
  "startDate",
  "targetDate",
] as const;

type Field = (typeof fields)[number];

// SplitFieldErrors maps API keys to form fields. Both use the same names here.
const fieldMap = Object.fromEntries(
  fields.map((field) => [field, field] as const),
);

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
    ? splitFieldErrors(error, fieldMap).fields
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

  function keepEdits() {
    if (!draft || write.isPending) return;
    write.reset();
    setDraft({ ...draft, version: project.version });
  }

  function discard() {
    write.reset();
    setDraft(null);
  }

  return {
    current,
    changed: fields.filter((field) => draft?.changes[field] !== undefined),
    error: error && writeProblem(error, "project"),
    errors,
    pending: write.isPending,
    saved: write.isSuccess,
    stale,
    edit,
    save,
    keepEdits,
    discard,
  };
}
