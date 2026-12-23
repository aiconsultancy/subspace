import { useState } from "react";

import { useChangeCycles } from "@/integrations/projects/cycles.ts";
import { useProject } from "@/integrations/projects/queries.ts";
import { toApiError } from "@/lib/api/errors.ts";
import { splitFieldErrors, writeProblem } from "@/lib/api/messages.ts";

import { cycleFields } from "@/lib/cycle-options.ts";

import type { Project } from "@/integrations/projects/types.ts";

type Schedule = Project["cycleSettings"];

function removalWarning(saved: Schedule, current: Schedule) {
  if (!saved.enabled) return null;

  if (!current.enabled)
    return "This closes the current cycle early and removes upcoming cycles. Unfinished work and issues in removed cycles lose their cycle assignments.";

  if (current.cyclesAhead < saved.cyclesAhead)
    return "This removes the extra upcoming cycles. Issues in those cycles lose their cycle assignments.";

  return null;
}

export function useCycleSettings(project: Project) {
  const write = useChangeCycles(project.key);
  const { refetch } = useProject(project.key);

  const [draft, setDraft] = useState<{
    version: number;
    changes: Partial<Schedule>;
  }>();

  const [confirming, setConfirming] = useState(false);
  const saved = project.cycleSettings;
  const current = { ...saved, ...draft?.changes };
  const error = write.error && toApiError(write.error);
  const conflict = error?.kind === "versionConflict";
  const waiting = conflict && project.version < (error.currentVersion ?? 0);

  const stale =
    draft !== undefined && (draft.version !== project.version || conflict);

  const changed = Object.values(cycleFields).some(
    (field) => current[field] !== saved[field],
  );

  const ready = changed && !stale && !write.isPending;

  function discard() {
    write.reset();
    setDraft(undefined);
    setConfirming(false);
  }

  function update(next: Schedule) {
    // Only reapply choices that still differ after a project refresh.
    const fields = Object.values(cycleFields).filter(
      (key) => next[key] !== saved[key],
    );

    const changes: Partial<Schedule> = Object.fromEntries(
      fields.map((key) => [key, next[key]]),
    );

    write.reset();
    setConfirming(false);
    setDraft(
      fields.length > 0 ? { version: project.version, changes } : undefined,
    );
  }

  function edit<Field extends keyof Schedule>(
    field: Field,
    value: Schedule[Field],
  ) {
    if (!stale) update({ ...current, [field]: value });
  }

  function keep() {
    if (draft && !waiting) update(current);
  }

  function save() {
    setConfirming(false);

    if (!ready || !draft) return;
    write.mutate(
      { ...current, version: draft.version },
      {
        onSuccess: () => {
          setDraft(undefined);
        },
      },
    );
  }

  const warning = removalWarning(saved, current);
  const messages = error ? splitFieldErrors(error, cycleFields) : null;

  const problem = error && !conflict ? writeProblem(error, "project") : null;

  const summary =
    messages && Object.keys(messages.fields).length > 0
      ? messages.others.join(" ")
      : problem;

  return {
    current,
    warning,
    error: summary,
    errors: messages?.fields ?? {},
    results:
      write.data?.project.version === project.version
        ? write.data.changes
        : null,
    ready,
    pending: write.isPending,
    dirty: draft !== undefined,
    stale: stale && !write.isPending,
    waiting,
    handleReload: () => {
      void refetch();
    },
    confirming: ready && confirming,
    handleCancel: () => {
      setConfirming(false);
    },
    handleSubmit: () => {
      if (warning) setConfirming(true);
      else save();
    },
    handleSave: save,
    handleDiscard: discard,
    handleKeep: keep,
    edit,
  };
}
