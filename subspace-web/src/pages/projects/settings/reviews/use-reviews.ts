import { useState } from "react";

import {
  useCodeReviews,
  useSaveCodeReviews,
} from "@/integrations/projects/code-reviews.ts";
import { toApiError, unlessGone } from "@/lib/api/errors.ts";
import { writeProblem } from "@/lib/api/messages.ts";

import { newRow, rowsProblem, toReviews, toRows } from "./rows.ts";

import type { Row } from "./rows.ts";

interface Draft {
  readonly version: number;
  readonly rows: readonly Row[];
}

export function useReviews(reference: string, editable: boolean) {
  const query = useCodeReviews(reference);
  const write = useSaveCodeReviews(reference);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [added, setAdded] = useState(0);
  const saved = unlessGone(query.data, query.error);
  const rows = draft?.rows ?? toRows(saved?.reviews ?? []);
  const stale = Boolean(draft && saved && draft.version !== saved.version);
  const problem = draft ? rowsProblem(rows) : null;

  function change(next: readonly Row[]) {
    if (!saved) return;
    write.reset();
    setDraft({ version: draft?.version ?? saved.version, rows: next });
  }

  function update(id: string, values: Partial<Row>) {
    change(rows.map((row) => (row.id === id ? { ...row, ...values } : row)));
  }

  function save() {
    if (!draft || stale || problem) return;
    write.mutate(
      { version: draft.version, reviews: toReviews(rows) },
      {
        onSuccess: () => {
          setDraft(null);
        },
      },
    );
  }

  return {
    loaded: Boolean(saved),
    failed: query.isError,
    rows,
    problem,
    error: write.error
      ? writeProblem(toApiError(write.error), "reviews")
      : null,
    dirty: draft !== null,
    stale: stale && !write.isPending,
    pending: write.isPending,
    saved: write.isSuccess,
    disabled: !editable || write.isPending,
    update,
    handleRefresh: () => {
      void query.refetch();
    },
    handleToggle: (name: string, on: boolean) => {
      change(
        on
          ? [...rows, newRow(name, name, false)]
          : rows.filter((row) => row.id !== name),
      );
    },
    handleAdd: () => {
      const id = `new-${String(added)}`;
      setAdded(added + 1);
      change([...rows, newRow(id, "", true)]);

      return id;
    },
    handleRemove: (id: string) => {
      change(rows.filter((row) => row.id !== id));
    },
    handleSave: save,
    handleDiscard: () => {
      write.reset();
      setDraft(null);
    },
    handleKeep: () => {
      if (!draft || !saved) return;
      write.reset();
      setDraft({ ...draft, version: saved.version });
    },
  };
}
