import { useState } from "react";

import { useApprovalPolicy } from "@/integrations/projects/approval-policy.ts";
import { useDocumentTypes } from "@/integrations/projects/document-types.ts";
import { useProject } from "@/integrations/projects/queries.ts";
import { useSettingsChange } from "@/integrations/projects/settings.ts";
import { toApiError } from "@/lib/api/errors.ts";
import { writeProblem } from "@/lib/api/messages.ts";

import {
  builtIn,
  kinds,
  policyUpdate,
  selection,
  validatePolicy,
} from "./policy.ts";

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

  const matchingVersion = reviews.data?.version === project.version;

  const ready =
    matchingVersion &&
    !reviews.isError &&
    !types.isError &&
    Boolean(types.data) &&
    !detail.isError;

  const loading =
    reviews.isPending ||
    types.isPending ||
    reviews.isFetching ||
    write.isPending;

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

  const validation =
    draft && value && latest
      ? validatePolicy({
          changes: draft.changes,
          value,
          latest,
          active,
          canName,
          people,
          modes: project.humanApprovalRuleModes,
        })
      : null;

  const error = write.error
    ? writeProblem(toApiError(write.error), "approval settings")
    : validation;

  const canSave = canEdit && Boolean(draft) && !stale && !validation;

  function save() {
    if (!canSave || !reviews.data || !draft) return;
    const body = policyUpdate(project, id, reviews.data.kinds, draft.changes);
    write.mutate(
      { kind: "details", body },
      {
        onSuccess: () => {
          setDraft(null);
        },
      },
    );
  }

  function handleRefresh() {
    void detail.refetch();
    void reviews.refetch();
    void types.refetch();

    if (editable) void candidates.refetch();
  }

  return {
    id,
    labels,
    value,
    latest,
    people,
    state: {
      active,
      canEdit,
      canName,
      canSave,
      dirty: Boolean(draft),
      stale,
      pending: write.isPending,
      saved: write.isSuccess,
      unavailable: !ready && !loading,
      candidateError: editable && candidates.isError,
      truncated: types.data?.more === true,
      error: write.isPending ? null : error,
    },
    actions: {
      handleChoose: choose,
      handleEdit: edit,
      handleSave: save,
      handleDiscard: discard,
      handleKeepEdits: keepEdits,
      handleRefresh,
    },
  };
}
