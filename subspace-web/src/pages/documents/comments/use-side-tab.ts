import { useCallback } from "react";

import { useServices } from "@/app/services-context.ts";
import { externalStore, useExternalStore } from "@/lib/external-store.ts";
import { useTargetComment } from "@/lib/hooks/use-comment-anchor.ts";
import { oncePer } from "@/lib/once-per.ts";

import type { Services } from "@/app/services.ts";

type SideTab = "comments" | "details";

const lastChoice = oncePer((_: Services) =>
  externalStore<{ readonly page: string; readonly tab: SideTab } | null>(null),
);

/**
 * What the column beside a document shows. The choice outlasts the column,
 * which is drawn anew for each revision and for the editor. It ends with a
 * link to a comment, which shows the comments, and with another document.
 */
export function useSideTab(documentId: string) {
  const choice = lastChoice(useServices());
  const last = useExternalStore(choice);
  const page = `${documentId} ${useTargetComment() ?? ""}`;

  const setTab = useCallback(
    (tab: SideTab) => {
      choice.set({ page, tab });
    },
    [choice, page],
  );

  return [last?.page === page ? last.tab : "comments", setTab] as const;
}
