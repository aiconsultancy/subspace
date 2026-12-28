/** Documents linked to issues, and where a document is used. */
import {
  keepPreviousData,
  useInfiniteQuery,
  useIsFetching,
  useQuery,
} from "@tanstack/react-query";

import { useServices } from "@/app/services-context.ts";
import { issueKeys } from "@/integrations/issues/keys.ts";
import {
  useLiveRefresh,
  useOnDocumentChange,
} from "@/integrations/live/hooks.ts";
import { useSessionMutation } from "@/integrations/issues/session-mutation.ts";
import { collectPages } from "@/lib/api/pages.ts";

import {
  changeLinkedDocuments,
  fetchDocumentPage,
  fetchDocumentUsePage,
  fetchLinkedDocumentPage,
} from "./api.ts";
import { documentKeys } from "./keys.ts";

import type { IssueDetail } from "@/integrations/issues/types.ts";
import type { IssueChangeAction } from "@/lib/live/live-updates.ts";

/**
 * The documents linked to an issue, and whether the person may change them.
 * The issue's own live refresh covers a link made by someone else, as the
 * key is under the issue's; a change to a listed document is covered here.
 */
export function useLinkedDocuments(issueId: string) {
  const { api } = useServices();

  const query = useQuery({
    queryKey: issueKeys.documents(issueId),
    queryFn: async () => {
      const { items, last } = await collectPages(async (page) =>
        fetchLinkedDocumentPage(
          api,
          { targetKind: "issue", targetId: issueId },
          page,
        ),
      );

      return {
        items,
        total: last.totalCount,
        canChange: last.canChangeReferences,
      };
    },
  });

  useOnDocumentChange((id) => {
    if (id === null || query.data?.items.some((item) => item.id === id))
      void query.refetch();
  });

  return query;
}

/** Whether an issue's linked documents are being read, for a part beside them. */
export function useLinkedDocumentsLoading(issueId: string) {
  return useIsFetching({ queryKey: issueKeys.documents(issueId) }) > 0;
}

/**
 * The documents a person can link, by title or text, newest save first.
 * The API leaves out archived ones. The last answer stays while the next
 * search loads.
 */
export function useDocumentSearch(q: string) {
  const { api } = useServices();

  return useInfiniteQuery({
    queryKey: documentKeys.search(q),
    initialPageParam: null as string | null,
    queryFn: async ({ pageParam, signal }) =>
      fetchDocumentPage(
        api,
        {
          limit: "20",
          ...(q !== "" && { q }),
          ...(pageParam !== null && { cursor: pageParam }),
        },
        signal,
      ),
    getNextPageParam: (page) => page.nextCursor,
    // A document saved between two pages can come back on the second.
    select: ({ pages }) => [
      ...new Map(
        pages.flatMap(({ items }) => items.map((item) => [item.id, item])),
      ).values(),
    ],
    placeholderData: keepPreviousData,
  });
}

/**
 * What can add, remove or rename a use: a change to the issue itself.
 * Comments and to-dos leave its links as they are.
 */
const useChanges: ReadonlySet<string> = new Set<IssueChangeAction>([
  "issueArchived",
  "issueMoved",
  "issueUnarchived",
  "issueUpdated",
]);

/**
 * Every project and issue the person can open that links to a document. A
 * link changes its issue, which can be in any of the `watched` projects.
 */
export function useDocumentUses(
  documentId: string,
  watched: readonly string[],
) {
  const { api } = useServices();

  const query = useQuery({
    queryKey: documentKeys.uses(documentId),
    queryFn: async () => {
      const { items, last } = await collectPages(async (page) =>
        fetchDocumentUsePage(api, documentId, page),
      );

      return { items, total: last.totalCount };
    },
  });

  useLiveRefresh(watched, (change) => {
    if (change === null || useChanges.has(change.action)) void query.refetch();
  });

  return query;
}

interface DocumentLinkChange {
  readonly action: "add" | "remove";
  readonly documentIds: readonly string[];
}

/**
 * Links documents to an issue or unlinks them. Either way the issue, its
 * documents and the documents' uses are read again: a refusal means that
 * what the page shows is out of date.
 */
export function useChangeDocumentLinks(
  issue: Pick<IssueDetail, "id" | "version">,
) {
  const { api, queryClient, accessResets } = useServices();

  const refresh = async () => {
    await Promise.all(
      [issueKeys.details, documentKeys.allUses].map(async (queryKey) =>
        queryClient.invalidateQueries({ queryKey }),
      ),
    );
  };

  return useSessionMutation(accessResets, {
    mutationFn: async ({ action, documentIds }: DocumentLinkChange) =>
      changeLinkedDocuments(
        api,
        { targetKind: "issue", targetId: issue.id },
        action,
        { version: issue.version, documentIds: [...documentIds] },
      ),
    onSuccess: refresh,
    onError: refresh,
  });
}
