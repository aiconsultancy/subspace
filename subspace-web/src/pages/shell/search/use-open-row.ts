import { useRouter } from "@tanstack/react-router";

import { isDocumentId } from "@/lib/document-search.ts";

import type { SearchPick } from "@/lib/search-recents.ts";
import type { PageOffer } from "./use-search-pages.ts";

/** Where each row that search offers leads. */
export function useOpenRow() {
  const router = useRouter();

  return {
    openPage: async ({ to, outcome }: PageOffer) =>
      router.navigate({ to, search: { outcome } }),

    openRecord: async ({ kind, key, projectKey }: SearchPick) => {
      if (kind === "issue")
        return router.navigate({
          to: "/issues/$issueKey",
          params: { issueKey: key },
        });

      if (kind === "decision")
        return router.navigate({
          to: "/decisions/$decisionId",
          params: { decisionId: key },
        });

      if (kind === "project")
        return router.navigate({
          to: "/projects/$projectKey",
          params: { projectKey: key },
        });

      // Found by its ID in a chosen project, so that project shows it.
      if (projectKey !== null && isDocumentId(key))
        return router.navigate({
          to: "/projects/$projectKey/documents/$documentId",
          params: { projectKey, documentId: key },
        });

      return router.navigate({
        to: "/documents/$reference",
        params: { reference: key },
      });
    },

    /** Opens Give access on People, over what People is showing if it is open. */
    openGiveAccess: async () => {
      const onPeople = router.state.location.pathname === "/admin/people";

      return router.navigate({
        to: "/admin/people",
        search: ({ project }) => ({
          project: onPeople ? project : undefined,
          grant: true,
        }),
        replace: onPeople,
      });
    },
  };
}
