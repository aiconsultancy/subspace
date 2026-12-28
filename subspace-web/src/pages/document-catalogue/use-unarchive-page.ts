import { notifyManager } from "@tanstack/react-query";
import { toast } from "sonner";

import { useServices } from "@/app/services-context.ts";
import { useUnarchiveDocument } from "@/integrations/documents/tree.ts";
import { toApiError } from "@/lib/api/errors.ts";
import { writeProblem } from "@/lib/api/messages.ts";

import type {
  DocumentListItem,
  ProjectDocument,
} from "@/integrations/documents/types.ts";

type ArchivedPage = Pick<DocumentListItem, "id" | "title" | "parentId">;

/** Where an unarchived page is. The API puts it at the top when the page above it is archived. */
function whereNow(before: ArchivedPage, { path }: ProjectDocument) {
  const parent = path.at(-1);

  if (parent) return `It is back under “${parent.title}”.`;

  return before.parentId === null
    ? "It is back at the top level."
    : "The page it was under is still archived, so it went to the end of the top level.";
}

/**
 * Unarchives a page, and says in a toast where it is now or why it was
 * refused. A button that is gone afterwards leaves the focus to `near`, or
 * to the page's main part once that is gone too.
 */
export function useUnarchivePage(near: HTMLElement | null = null) {
  const { catalogueTrail, sessionResets } = useServices();
  const unarchive = useUnarchiveDocument();

  const change = async (page: ArchivedPage) => {
    const scope = sessionResets.scope();

    try {
      const saved = await unarchive.mutateAsync(page.id);

      if (!scope.current) return;

      for (const { id } of saved.path) catalogueTrail.setOpen(id, true);

      toast.success(`“${page.title}” unarchived. ${whereNow(page, saved)}`);
    } catch (error) {
      if (!scope.current) return;

      toast.error(
        `“${page.title}” was not unarchived. ${writeProblem(toApiError(error), "document")}`,
      );
    }

    // This runs once the lists that were read again are on screen.
    notifyManager.schedule(() => {
      if (document.activeElement !== document.body) return;

      const target = near?.isConnected
        ? near
        : document.querySelector<HTMLElement>("main");

      target?.focus();
    });
  };

  return {
    busy: unarchive.isPending,
    handleUnarchive: (page: ArchivedPage) => {
      void change(page);
    },
  };
}
