import { useState } from "react";

import { useServices } from "@/app/services-context.ts";
import { useMoveDocument } from "@/integrations/documents/tree.ts";
import { isApiError } from "@/lib/api/errors.ts";

import { activePagesBelow, moveProblem } from "./page-tree.ts";

import type { DocumentListItem } from "@/integrations/documents/types.ts";
import type { PageTreeState } from "./use-page-tree.ts";

/** The choice of no parent. A page's own ID is the choice of that page. */
export const topChoice = "top";

export type MovePage = ReturnType<typeof useMovePage>;

/** Choosing a page's new parent: the places, whether the chosen one fits, and the move itself. */
export function useMovePage(
  { pages, handleClose, handleDone }: PageTreeState,
  page: DocumentListItem,
) {
  const { catalogueTrail } = useServices();
  const move = useMoveDocument();
  const [choice, setChoice] = useState("");
  const places = activePagesBelow(pages, null);
  const target = places.find((place) => place.page.id === choice) ?? null;
  const chosen = target !== null || choice === topChoice;
  const problem = chosen ? moveProblem(pages, page, target) : null;

  // After a conflict, the page has to be read again before another try.
  const outdated =
    isApiError(move.error, "versionConflict") &&
    move.variables?.document.version === page.version;

  return {
    page,
    places,
    choice,
    /** Why the page can't go to the chosen place. */
    problem,
    /** How many pages move with it. */
    along: activePagesBelow(pages, page.id).length,
    ready: chosen && problem === null && !move.isPending && !outdated,
    moving: move.isPending,
    error: move.error,
    /** Closes the drawer, unless a move is on its way: that shows how it went. */
    handleClose: () => {
      if (!move.isPending) handleClose();
    },
    handleChoose: (next: string) => {
      if (!outdated) move.reset();

      setChoice(next);
    },
    handleMove: () => {
      move.mutate(
        { document: page, parentId: target?.page.id ?? null },
        {
          onSuccess: ({ document }) => {
            for (const { id } of document.path)
              catalogueTrail.setOpen(id, true);

            handleDone(
              target
                ? `“${page.title}” moved under “${target.page.title}”.`
                : `“${page.title}” moved to the top level.`,
            );
          },
        },
      );
    },
  };
}
