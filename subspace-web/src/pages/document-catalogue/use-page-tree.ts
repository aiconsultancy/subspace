import { notifyManager } from "@tanstack/react-query";
import { useState } from "react";

import { canManageProjectPages } from "@/integrations/documents/access.ts";
import { useMoveDocument } from "@/integrations/documents/tree.ts";
import { useIdentity } from "@/integrations/identity/queries.ts";
import { canEditWorkIn } from "@/integrations/issues/access.ts";

import { byParent, isActive, notMoved } from "./page-tree.ts";

import type { DocumentListItem } from "@/integrations/documents/types.ts";
import type { Project } from "@/integrations/projects/types.ts";
import type { DocumentSearch } from "@/lib/document-search.ts";

/** What the person asked to do with a page, in the dialog that is open for it. */
export interface PageAction {
  readonly kind: "create" | "move" | "archive";
  readonly page: DocumentListItem;
}

export interface PageTreeOptions {
  readonly project: Project;
  /** The catalogue view that a document leads back to. */
  readonly search: DocumentSearch;
  /** Every page of the project, archived ones included. */
  readonly pages: readonly DocumentListItem[];
  /** Reads the pages again. */
  readonly onRefresh: () => void;
}

export type PageTreeState = ReturnType<typeof usePageTree>;

/** A project's page tree and its actions: who may do what, the open dialog, and how a move went. */
export function usePageTree({
  project,
  search,
  pages: all,
  onRefresh,
}: PageTreeOptions) {
  const identity = useIdentity();
  const move = useMoveDocument();
  const [container, setContainer] = useState<HTMLDivElement | null>(null);
  const [asked, setAsked] = useState<PageAction | null>(null);
  const [announcement, setAnnouncement] = useState("");
  const [problem, setProblem] = useState<string | null>(null);

  const pages = byParent(all);
  const findPage = (id: string | null) => all.find((page) => page.id === id);

  /** A page's menu button, or the tree when the page is no longer in it. */
  const focusPage = (id: string) => {
    const button = container?.querySelector<HTMLElement>(
      `[data-actions-for="${id}"]`,
    );

    (button ?? container)?.focus();
  };

  return {
    project,
    search,
    pages,
    findPage,
    /** The pages to show below one, or at the top for null. */
    childrenOf: (id: string | null) =>
      (pages.get(id) ?? []).filter((page) => isActive(page)),
    canSave: canEditWorkIn(identity, project),
    canManage: canManageProjectPages(identity, project),
    container,
    setContainer,
    /** The page is as it was last read, so a try after a conflict sends its new version. */
    action: asked && { ...asked, page: findPage(asked.page.id) ?? asked.page },
    announcement,
    problem,
    ordering: move.isPending,
    /** Opens a dialog, which goes by the pages as they are now. */
    handleAsk: (next: PageAction) => {
      setProblem(null);
      setAnnouncement("");
      setAsked(next);
      onRefresh();
    },
    handleClose: () => {
      setAsked(null);
    },
    /** Closes the dialog after its write, and says what it did. */
    handleDone: (text: string) => {
      setAsked(null);
      setAnnouncement(text);
    },
    /** Gives the focus back to the page that a dialog was open for. */
    handleClosed: (event: Event) => {
      event.preventDefault();

      if (asked) focusPage(asked.page.id);
    },
    /** Moves a page past the one beside it. */
    handleOrder: async (
      page: DocumentListItem,
      direction: "up" | "down",
      { id }: DocumentListItem,
    ) => {
      setProblem(null);
      setAnnouncement("");

      try {
        await move.mutateAsync({
          document: page,
          parentId: page.parentId,
          position: direction === "up" ? { before: id } : { after: id },
        });
        setAnnouncement(`“${page.title}” moved ${direction}.`);
      } catch (error) {
        setProblem(notMoved(page.title, error));
      }

      // The browser drops the focus of a row that moves. This runs once the
      // rows that were read again are on screen.
      notifyManager.schedule(() => {
        if (document.activeElement === document.body) focusPage(page.id);
      });
    },
  };
}
