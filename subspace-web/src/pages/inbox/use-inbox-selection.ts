import { useMutation } from "@tanstack/react-query";
import { useEffect, useState } from "react";

import { useServices } from "@/app/services-context.ts";
import { useMarkSelected } from "@/integrations/notifications/mutations.ts";
import { pageCap } from "@/lib/api/pages.ts";

import type { SessionScope } from "@/app/access-resets.ts";
import type { useInbox } from "@/integrations/notifications/queries.ts";
import type { NotificationItem } from "@/integrations/notifications/types.ts";

type Inbox = ReturnType<typeof useInbox>;

function ids(rows: readonly NotificationItem[]) {
  return new Set(rows.map((item) => item.id));
}

/** The list and the selection have the same lifetime and scope. */
export function useInboxSelection(
  list: Inbox,
  rows: readonly NotificationItem[],
  key: string,
) {
  const { accessResets } = useServices();

  const [selection, setSelection] = useState({
    view: key,
    picked: new Set<string>(),
  });

  const { view, picked } = selection;

  function setPicked(next: Set<string>) {
    setSelection((previous) =>
      previous.view === key ? { view: key, picked: next } : previous,
    );
  }

  const selected = ids(rows.filter((row) => picked.has(row.id)));

  if (view !== key) {
    setSelection({ view: key, picked: new Set() });
  }

  // Only select all when the last page has actually arrived. Reuse the
  // infinite query, so every selected notification is visible and editable.
  const expand = useMutation({
    mutationKey: ["expandInbox", key],
    mutationFn: async (scope: SessionScope) => {
      async function more(
        left: number,
      ): Promise<"complete" | "capped" | "aborted"> {
        const next = await list.fetchNextPage({
          cancelRefetch: false,
          throwOnError: true,
        });

        if (!scope.current || !next.data) return "aborted";

        if (!next.hasNextPage) {
          setPicked(ids(next.data.pages.flatMap((page) => page.items)));

          return "complete";
        }

        return left > 1 ? more(left - 1) : "capped";
      }

      return more(pageCap);
    },
  });

  const batch = useMarkSelected(key);

  useEffect(
    () =>
      accessResets.register(() => {
        setSelection({ view: key, picked: new Set() });
      }),
    [accessResets, key],
  );

  function select(next: Set<string>) {
    expand.reset();
    batch.reset();
    setPicked(next);
  }

  return {
    selected,
    busy: expand.isPending || batch.isPending,
    expandFailed: expand.isError && expand.variables.current,
    more: expand.data === "capped" && expand.variables.current,
    retry: batch.data?.size ? batch.variables.read : undefined,
    selectAll: () => {
      batch.reset();
      expand.mutate(accessResets.scope());
    },
    selectLoaded: () => {
      select(ids(rows));
    },
    clear: () => {
      select(new Set());
    },
    toggle: (id: string) => {
      const next = new Set(selected);

      if (!next.delete(id)) next.add(id);
      select(next);
    },
    /** The selected ones, or only those given. */
    mark: (read: boolean, only: ReadonlySet<string> = selected) => {
      batch.mutate(
        { read, selected: only, scope: accessResets.scope() },
        {
          onSuccess: (failed) => {
            if (!failed) return;

            // Only the failed ones stay selected, to retry. Without any, what
            // was selected apart from these stays.
            setPicked(
              failed.size > 0
                ? failed
                : new Set([...selected].filter((id) => !only.has(id))),
            );
          },
        },
      );
    },
  };
}
