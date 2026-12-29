import { useLocation } from "@tanstack/react-router";
import { useCallback } from "react";

import { useServices } from "@/app/services-context.ts";
import { externalStore, useExternalStore } from "@/lib/external-store.ts";
import { useTargetComment } from "@/lib/hooks/use-comment-anchor.ts";
import { oncePer } from "@/lib/once-per.ts";

import type { Services } from "@/app/services.ts";

type SideTab = "comments" | "details";

interface SidebarView {
  readonly tab: SideTab;
  readonly hidden: boolean;
}

interface Choice extends SidebarView {
  readonly documentId: string;
  /** The entry in the browser's history where it was made. */
  readonly visit: string | undefined;
}

const lastChoice = oncePer((_: Services) => externalStore<Choice | null>(null));
const initialView: SidebarView = { tab: "comments", hidden: false };

/** The sidebar choice outlasts the reader and editor. Opening a comment link reveals the comments. */
export function useDocumentSidebar(documentId: string) {
  const choice = lastChoice(useServices());
  const last = useExternalStore(choice);
  const visit = useLocation({ select: ({ state }) => state.key });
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
