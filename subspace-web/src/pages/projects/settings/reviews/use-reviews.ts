import { useState } from "react";

import {
  useCodeReviews,
  useSaveCodeReviews,
} from "@/integrations/projects/code-reviews.ts";
import { toApiError, unlessGone } from "@/lib/api/errors.ts";
import { writeProblem } from "@/lib/api/messages.ts";

import {
  describe,
  newRow,
  readyId,
  rowsProblem,
  toReviews,
  toRows,
} from "./rows.ts";

import type { Row } from "./rows.ts";

interface Draft {
  /** The saved list that the person started from. */
  readonly base: string;
  readonly rows: readonly Row[];
}

export function useReviews(reference: string, editable: boolean) {
  const query = useCodeReviews(reference);
  const write = useSaveCodeReviews(reference);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [added, setAdded] = useState(0);
  const saved = unlessGone(query.data, query.error);
  const rows = draft?.rows ?? toRows(saved?.reviews ?? []);
  const latest = JSON.stringify(saved?.reviews);

  // Another change to the project moves its version and leaves this list as it is.
  const overtaken =
    draft !== null && saved !== undefined && draft.base !== latest;

  const problem = draft ? rowsProblem(rows) : null;

  function change(next: readonly Row[]) {
    if (!saved) return;
    write.reset();
    setDraft({ base: draft?.base ?? latest, rows: next });
  }

  function update(id: string, values: Partial<Row>) {
    change(rows.map((row) => (row.id === id ? { ...row, ...values } : row)));
  }

  function save() {
    if (!draft || !saved || overtaken || problem) return;
    write.mutate(
      { version: saved.version, reviews: toReviews(rows) },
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
    theirs: overtaken && !write.isPending ? describe(saved.reviews) : null,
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
          ? [...rows, newRow(readyId(name), name, false)]
          : rows.filter((row) => row.id !== readyId(name)),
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
    handleReplace: () => {
      if (!draft) return;
      write.reset();
      setDraft({ ...draft, base: latest });
    },
  };
}
