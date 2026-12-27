import { notifyManager } from "@tanstack/react-query";
import { useState } from "react";

import { canManageProjectPages } from "@/integrations/documents/access.ts";
import { useOrderDocument } from "@/integrations/documents/tree.ts";
import { useIdentity } from "@/integrations/identity/queries.ts";
import { canEditWorkIn } from "@/integrations/issues/access.ts";

import { notMoved } from "./page-tree.ts";

import type { OrderDirection } from "@/integrations/documents/tree.ts";
import type { DocumentListItem } from "@/integrations/documents/types.ts";
import type { Project } from "@/integrations/projects/types.ts";
import type { DocumentSearch } from "@/lib/document-search.ts";

/** What the person asked to do with a page, in the dialog that is open for it. */
export interface PageAction {
  readonly kind: "create" | "move" | "archive";
  readonly page: DocumentListItem;
}

export type PageTreeState = ReturnType<typeof usePageTree>;

/** The actions of a project's page tree: who may do what, the open dialog, and how a move went. */
export function usePageTree(project: Project, search: DocumentSearch) {
  const identity = useIdentity();
  const order = useOrderDocument();
  const [container, setContainer] = useState<HTMLDivElement | null>(null);
  const [action, setAction] = useState<PageAction | null>(null);
  const [announcement, setAnnouncement] = useState("");
  const [problem, setProblem] = useState<string | null>(null);

  /** A page's menu button, or the tree when the page is no longer in it. */
  const focusPage = (id: string) => {
    const button = container?.querySelector<HTMLElement>(`[data-page="${id}"]`);

    (button ?? container)?.focus();
  };

  return {
    project,
    /** The catalogue view that a document leads back to. */
    search,
    canSave: canEditWorkIn(identity, project),
    canManage: canManageProjectPages(identity, project),
    container,
    setContainer,
    action,
    announcement,
    problem,
    ordering: order.isPending,
    handleAsk: (next: PageAction) => {
      setProblem(null);
      setAnnouncement("");
      setAction(next);
    },
    handleClose: () => {
      setAction(null);
    },
    /** Closes the dialog after its write, and says what it did. */
    handleDone: (text: string) => {
      setAction(null);
      setAnnouncement(text);
    },
    /** Gives the focus back to the page that a dialog was open for. */
    handleClosed: (event: Event, page: DocumentListItem) => {
      event.preventDefault();
      focusPage(page.id);
    },
    handleOrder: async (page: DocumentListItem, direction: OrderDirection) => {
      setProblem(null);
      setAnnouncement("");

      try {
        await order.mutateAsync({ document: page, direction });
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
