import { useQueries } from "@tanstack/react-query";
import { useState } from "react";

import { useServices } from "@/app/services-context.ts";
import { fetchReplies } from "@/integrations/issues/api.ts";
import { issueKeys } from "@/integrations/issues/keys.ts";
import { unlessGone } from "@/lib/api/errors.ts";

import type { Thread } from "@/integrations/issues/api.ts";

export interface Paging {
  readonly more: boolean;
  readonly busy: boolean;
  readonly failed: boolean;
  readonly extended: boolean;
  readonly load: () => void;
}

interface Batch {
  readonly key: string;
  readonly root: string;
  readonly cursor: string;
}

/** Keep extra replies in the discussion model so author filters and links see them too. */
export function useArchiveReplies(
  key: string,
  threads: readonly Thread[] | undefined,
  enabled: boolean,
) {
  const { api } = useServices();
  const [requests, setRequests] = useState<readonly Batch[]>([]);
  const byRoot = new Map(threads?.map((thread) => [thread.root.id, thread]));

  const batches = requests.filter(
    (request) => request.key === key && byRoot.has(request.root),
  );

  // Deliberately share the archive prefix. Moving a thread or revoking
  // access must invalidate its continuations together with the root.
  const results = useQueries({
    queries: batches.map(({ root, cursor }) => ({
      queryKey: [...issueKeys.archivedThreads(key), root, cursor],
      queryFn: async ({ signal }: { signal: AbortSignal }) =>
        fetchReplies(api, key, root, signal, cursor),
      enabled,
    })),
  });

  // The useQueries hook returns results in input order. Pair each batch once, in
  // request order, dropping any suffix no longer advertised after refresh.
  const pending = new Map<string, (typeof results)[number]>();
  const extended = new Set<string>();

  const retained = batches.filter(({ root, cursor }, index) => {
    const thread = byRoot.get(root);
    const result = results[index];

    if (!result || thread?.nextReplyCursor !== cursor) return false;

    if (!unlessGone(true, result.error)) {
      byRoot.set(root, { ...thread, nextReplyCursor: null });

      return true;
    }

    const { data } = result;

    if (data) {
      extended.add(root);
      byRoot.set(root, {
        ...thread,
        replies: [...thread.replies, ...data.replies],
        nextReplyCursor: data.nextReplyCursor,
      });
    } else pending.set(root, result);

    return true;
  });

  if (retained.length !== requests.length) setRequests(retained);

  function paging({ root, nextReplyCursor: cursor }: Thread): Paging {
    const result = pending.get(root.id);

    return {
      more: Boolean(cursor),
      extended: extended.has(root.id),
      busy: result?.isFetching ?? false,
      failed: result?.isError ?? false,
      load: () => {
        if (result) void result.refetch();
        else if (cursor)
          setRequests((prior) => [...prior, { key, root: root.id, cursor }]);
      },
    };
  }

  return { expanded: threads && [...byRoot.values()], paging };
}
