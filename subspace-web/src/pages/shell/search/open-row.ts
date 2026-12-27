import { isDocumentId } from "@/lib/document-search.ts";
import { rememberSearch } from "@/lib/search-recents.ts";

import type { useRouter } from "@tanstack/react-router";
import type { RecordRow } from "./groups.ts";

type Router = ReturnType<typeof useRouter>;

/** Opens a record's page, and remembers one that search found. */
export async function openRecord(
  router: Router,
  user: string,
  { type, record }: RecordRow,
) {
  const { kind, key, projectKey } = record;

  if (type === "record") rememberSearch(user, record);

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
}

/** Opens Give access on People, over what People is showing if it is open. */
export async function openGiveAccess(router: Router) {
  const onPeople = router.state.location.pathname === "/admin/people";

  return router.navigate({
    to: "/admin/people",
    search: ({ project }) => ({
      project: onPeople ? project : undefined,
      grant: true,
    }),
    replace: onPeople,
  });
}
