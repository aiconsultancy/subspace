import { useRouter } from "@tanstack/react-router";

import { isDocumentId } from "@/lib/document-search.ts";
import { useOpenProjectIssueSearch } from "@/pages/issues/use-issue-return.ts";

import { useAfterClose } from "./use-after-close.ts";

import type { SearchPick } from "@/lib/search-recents.ts";
import type { ActionOffer } from "./use-palette-start.ts";
import type { PageOffer } from "./use-search-pages.ts";

interface OpenRowOptions {
  /** Starts an issue in the project search names; empty when it names none. */
  readonly onNewIssue: (project: string) => void;
  readonly restoreFocus: (event: Event) => void;
}

/** Where each row that search offers leads. */
export function useOpenRow({ onNewIssue, restoreFocus }: OpenRowOptions) {
  const router = useRouter();
  const issueSearch = useOpenProjectIssueSearch();
  const { runAfterClose, handleCloseAutoFocus } = useAfterClose(restoreFocus);

  /** Opens Give access on People, over what People is showing if it is open. */
  const openGiveAccess = async () => {
    const onPeople = router.state.location.pathname === "/admin/people";

    return router.navigate({
      to: "/admin/people",
      search: ({ project }) => ({
        project: onPeople ? project : undefined,
        grant: true,
      }),
      replace: onPeople,
    });
  };

  return {
    handleCloseAutoFocus,

    openAction: ({
      id,
      project,
    }: { readonly project: string } & ActionOffer) => {
      runAfterClose(async () => {
        if (id === "newIssue") onNewIssue(project);
        else await openGiveAccess();
      });
    },

    openPage: async ({ to, outcome }: PageOffer) =>
      router.navigate({ to, search: { outcome } }),

    openRecord: async ({ kind, key, projectKey }: SearchPick) => {
      if (kind === "issue")
        return router.navigate({
          to: "/issues/$issueKey",
          params: { issueKey: key },
          search: issueSearch,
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
  };
}
