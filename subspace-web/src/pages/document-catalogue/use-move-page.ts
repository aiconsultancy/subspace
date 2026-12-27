import { useState } from "react";

import { useServices } from "@/app/services-context.ts";
import {
  useDocumentTree,
  useMoveDocument,
} from "@/integrations/documents/tree.ts";

import { activePagesBelow, moveProblem, pagesBelow } from "./page-tree.ts";

import type { DocumentListItem } from "@/integrations/documents/types.ts";
import type { Project } from "@/integrations/projects/types.ts";

/** The choice of no parent. A page's own ID is the choice of that page. */
export const topChoice = "top";

export type MovePage = ReturnType<typeof useMovePage>;

/** Choosing a page's new parent: the places, whether the chosen one fits, and the move itself. */
export function useMovePage(
  opened: DocumentListItem,
  project: Project,
  onDone: (announcement: string) => void,
) {
  const { catalogueTrail } = useServices();
  const tree = useDocumentTree(project);
  const move = useMoveDocument();
  const [choice, setChoice] = useState("");
  const pages = tree.data ?? [];
  // After a conflict the tree is read again: the next try sends that version.
  const page = pages.find(({ id }) => id === opened.id) ?? opened;

  const places = pagesBelow(pages, null).filter(
    (place) => place.page.archivedAt === null,
  );

  const target = places.find((place) => place.page.id === choice) ?? null;
  const chosen = target !== null || choice === topChoice;
  const problem = chosen ? moveProblem(pages, page, target) : null;

  return {
    tree,
    page,
    places,
    choice,
    /** Why the page can't go to the chosen place. */
    problem,
    /** How many pages move with it. */
    along: activePagesBelow(pages, page.id),
    ready: chosen && problem === null && !move.isPending,
    moving: move.isPending,
    error: move.error,
    handleChoose: (next: string) => {
      move.reset();
      setChoice(next);
    },
    handleMove: () => {
      move.mutate(
        { document: page, parentId: target?.page.id ?? null },
        {
          onSuccess: () => {
            if (target) catalogueTrail.setOpen(target.page.id, true);

            onDone(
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
