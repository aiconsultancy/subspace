import { useLocation, useRouter } from "@tanstack/react-router";
import { useCallback } from "react";

import { useServices } from "@/app/services-context.ts";
import { externalStore, useExternalStore } from "@/lib/external-store.ts";
import { useTargetComment } from "@/lib/hooks/use-comment-anchor.ts";
import { oncePer } from "@/lib/once-per.ts";

import type { RegisteredRouter } from "@tanstack/react-router";
import type { Services } from "@/app/services.ts";

type SideTab = "comments" | "details";

interface SidebarView {
  readonly tab: SideTab;
  readonly hidden: boolean;
}

interface Visit {
  readonly entry: string | undefined;
}

interface Choice extends SidebarView {
  readonly documentId: string;
  readonly visit: Visit;
}

const lastChoice = oncePer((_: Services) => externalStore<Choice | null>(null));
const initialView: SidebarView = { tab: "comments", hidden: false };

// Invalidation can replace the location without changing its history entry.
// Returning to an earlier entry starts a fresh visit.
const currentVisit = oncePer((router: RegisteredRouter) => {
  const { __TSR_key: initialEntry } = router.state.location.state;
  let visit: Visit = { entry: initialEntry };

  router.subscribe("onBeforeNavigate", ({ toLocation }) => {
    const { __TSR_key: entry } = toLocation.state;

    if (visit.entry !== entry) visit = { entry };
  });

  return () => visit;
});

/** The sidebar choice outlasts the reader and editor. Opening a comment link reveals the comments. */
export function useDocumentSidebar(documentId: string) {
  const choice = lastChoice(useServices());
  const last = useExternalStore(choice);
  const visit = useLocation({ select: currentVisit(useRouter()) });
  const target = useTargetComment();

  const stands =
    last?.documentId === documentId &&
    (target === undefined || last.visit === visit);

  const { tab, hidden } = stands ? last : initialView;

  const setTab = useCallback(
    (next: SideTab) => {
      choice.set({ documentId, visit, tab: next, hidden: false });
    },
    [choice, documentId, visit],
  );

  const setHidden = (next: boolean) => {
    choice.set({ documentId, visit, tab, hidden: next });
  };

  return { tab, setTab, hidden, setHidden, visit, target };
}
