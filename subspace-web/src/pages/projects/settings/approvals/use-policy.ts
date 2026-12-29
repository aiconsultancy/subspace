import { useState } from "react";

import { useApprovalPolicy } from "@/integrations/projects/approval-policy.ts";
import { useDocumentTypes } from "@/integrations/projects/document-types.ts";
import { useProject } from "@/integrations/projects/queries.ts";
import { useSettingsChange } from "@/integrations/projects/settings.ts";
import { toApiError, unlessGone } from "@/lib/api/errors.ts";
import { writeProblem } from "@/lib/api/messages.ts";
import { typeLabel } from "@/pages/projects/document-types/type-label.ts";

import {
  builtIn,
  kinds,
  policyUpdate,
  selection,
  validatePolicy,
} from "./policy.ts";

import type { Selection } from "./policy.ts";
import type { DocumentType, Project } from "@/integrations/projects/types.ts";

interface Draft {
  readonly version: number;
  readonly changes: Partial<Selection>;
}

function policyTypes(
  project: Project,
  id: string,
  items: readonly DocumentType[],
) {
  const active =
    builtIn(id) || items.some((item) => item.id === id && item.isActive);

  const labels = new Map(Object.entries(kinds));

  for (const item of items) labels.set(item.id, typeLabel(item));

  for (const key of [...project.requiredHumanApprovalTypes, id]) {
    if (!labels.has(key))
      labels.set(key, `Unavailable type (…${key.slice(-6)})`);
  }

  return { active, labels };
}

export function usePolicy(project: Project, editable: boolean) {
  const { reviews, candidates } = useApprovalPolicy(project.key, editable);
  const types = useDocumentTypes();
  const detail = useProject(project.key);
  const [id, setId] = useState("design");
  const [draft, setDraft] = useState<Draft | null>(null);
  const write = useSettingsChange(project.key);
  const requirements = unlessGone(reviews.data, reviews.error);
  const catalogue = unlessGone(types.data, types.error);

  const eligible = editable
    ? unlessGone(candidates.data, candidates.error)
    : undefined;

  const people = eligible?.items ?? [];
  const matchingVersion = requirements?.version === project.version;
  const sources = [reviews, types, detail];
  const loading = sources.some((query) => query.isFetching) || write.isPending;
  const failed = sources.some((query) => query.isError);

  // A refresh can arrive between keystrokes. Keep the existing draft editable
  // until access is revoked. Applying it still needs a verified snapshot.
  const canEdit =
    editable &&
    !write.isPending &&
    Boolean(catalogue) &&
    Boolean(requirements) &&
    (matchingVersion || draft !== null);

  const verified =
    canEdit &&
    matchingVersion &&
    !loading &&
    sources.every((query) => query.isSuccess);

  const canName = eligible !== undefined;
  const stale = draft !== null && draft.version !== project.version;

  const { active, labels } = policyTypes(project, id, catalogue?.items ?? []);

  const latest = requirements
    ? selection(project, id, requirements.kinds)
    : null;

  const value = latest ? { ...latest, ...draft?.changes } : null;

  function edit(change: Partial<Selection>) {
    if (!canEdit) return;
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
    if (!draft || !verified) return;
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
          canName: editable && candidates.isSuccess,
          people,
          modes: project.humanApprovalRuleModes,
        })
      : null;

  const error = write.error
    ? writeProblem(toApiError(write.error), "approval settings")
    : validation;

  const canSave =
    verified &&
    Boolean(draft) &&
    !candidates.isFetching &&
    !stale &&
    !validation;

  function save() {
    if (!canSave || !draft) return;
    const body = policyUpdate(project, id, requirements.kinds, draft.changes);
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
      canKeep: verified,
      canSave,
      dirty: Boolean(draft),
      stale,
      pending: write.isPending,
      saved: write.isSuccess,
      unavailable: !loading && (!matchingVersion || failed),
      candidateError: editable && candidates.isError,
      truncated: catalogue?.more === true,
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
