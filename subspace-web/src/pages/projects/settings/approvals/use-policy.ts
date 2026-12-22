import { useState } from "react";

import { useApprovalPolicy } from "@/integrations/projects/approval-policy.ts";
import { useDocumentTypes } from "@/integrations/projects/document-types.ts";
import { useProject } from "@/integrations/projects/queries.ts";
import { useSettingsChange } from "@/integrations/projects/settings.ts";
import { toApiError } from "@/lib/api/errors.ts";
import { writeProblem } from "@/lib/api/messages.ts";

import { builtIn, kinds, policyUpdate, selection } from "./policy.ts";

import type { Selection } from "./policy.ts";
import type { Project } from "@/integrations/projects/types.ts";

interface Draft {
  readonly version: number;
  readonly changes: Partial<Selection>;
}

export function usePolicy(project: Project, editable: boolean) {
  const { reviews, candidates } = useApprovalPolicy(project.key, editable);
  const types = useDocumentTypes();
  const detail = useProject(project.key);
  const [id, setId] = useState("design");
  const [draft, setDraft] = useState<Draft | null>(null);
  const write = useSettingsChange(project.key);
  const people = editable && candidates.isSuccess ? candidates.data.items : [];

  const ready =
    reviews.data?.version === project.version &&
    !reviews.isError &&
    !types.isError &&
    Boolean(types.data) &&
    !detail.isError;

  const canEdit = ready && editable && !write.isPending;
  const canName = editable && candidates.isSuccess;
  const stale = draft !== null && draft.version !== project.version;

  const active =
    builtIn(id) ||
    types.data?.items.some((item) => item.id === id && item.isActive) === true;

  const labels = new Map(Object.entries(kinds));

  for (const item of types.data?.items ?? [])
    labels.set(item.id, item.isActive ? item.name : `${item.name} (retired)`);

  for (const key of [...project.requiredHumanApprovalTypes, id]) {
    if (!labels.has(key))
      labels.set(key, `Unavailable type (…${key.slice(-6)})`);
  }

  const latest = reviews.data
    ? selection(project, id, reviews.data.kinds)
    : null;

  const value = latest ? { ...latest, ...draft?.changes } : null;

  function edit(change: Partial<Selection>) {
    write.reset();
    setDraft({
      version: draft?.version ?? project.version,
      changes: { ...draft?.changes, ...change },
    });
  }

  function discard() {
    write.reset();
    setDraft(null);
  }

  function choose(key: string) {
    if (!draft) {
      write.reset();
      setId(key);
    }
  }

  function keepEdits() {
    if (!draft || !canEdit) return;
    write.reset();
    setDraft({ ...draft, version: project.version });
  }

  function problem() {
    if (!draft || !value || !latest) return null;

    if (!active && value.required && !latest.required)
      return "Only active document types can be required.";

    if (value.models.some((row) => !/[\p{L}\p{N}]/u.test(row.model)))
      return "Enter a name for every model.";
    const { mode, people: ids } = value.reviewers;

    if (value.required || value.frontend) {
      if (!draft.changes.reviewers) return null;

      if (!canName) return "Approver choices are unavailable.";

      if (
        (mode === "all" || mode === "any") &&
        !project.humanApprovalRuleModes?.includes(mode)
      )
        return "Choose an available approval method.";

      if (mode !== "open" && ids.length === 0)
        return "Choose at least one approver.";

      if (ids.some((person) => !people.some((item) => item.userId === person)))
        return "Replace unavailable reviewers before changing this rule.";
    } else if (
      draft.changes.reviewers &&
      draft.changes.required === undefined &&
      draft.changes.frontend === undefined
    ) {
      return "Approval is no longer required. Enable approval or discard the reviewer changes.";
    } else if (!canName && latest.reviewers.people.length > 0)
      return "Removing named approvers requires access to the project initiative.";

    return null;
  }

  const validation = problem();

  const error = write.error
    ? writeProblem(toApiError(write.error), "approval settings")
    : validation;

  const canSave = canEdit && Boolean(draft) && !stale && !validation;

  function save() {
    if (!canSave || !reviews.data || !draft) return;
    const body = policyUpdate(project, id, reviews.data.kinds, draft.changes);
    write.mutate(
      { kind: "approvals", body },
      {
        onSuccess: () => {
          setDraft(null);
        },
      },
    );
  }

  return {
    id,
    labels,
    choose,
    value,
    latest,
    active,
    people,
    canEdit,
    canName,
    canSave,
    handleSave: save,
    edit,
    handleDiscard: discard,
    handleKeepEdits: keepEdits,
    dirty: Boolean(draft),
    stale,
    pending: write.isPending,
    saved: write.isSuccess,
    unavailable:
      !ready &&
      !reviews.isPending &&
      !types.isPending &&
      !reviews.isFetching &&
      !write.isPending,
    candidateError: editable && candidates.isError,
    truncated: types.data?.more === true,
    handleRefresh: () => {
      void detail.refetch();
      void reviews.refetch();
      void types.refetch();

      if (editable) void candidates.refetch();
    },
    error: write.isPending ? null : error,
  };
}
