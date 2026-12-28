import { Dialog } from "radix-ui";
import { Suspense, lazy, useState } from "react";

import { useIdentity } from "@/integrations/identity/queries.ts";
import { useSearchSupport } from "@/integrations/search/support.ts";

import { useOnLeave } from "./use-on-leave.ts";
import { useSearchModal } from "./use-search-modal.ts";

import type { ReactNode } from "react";

const loadNewIssue = async () => import("./NewIssue.tsx");

const SearchPalette = lazy(async () => {
  // Fetches New issue early, so that choosing it does not wait for its file.
  void Promise.allSettled([loadNewIssue()]);

  const { SearchPalette: Palette } = await import("./SearchPalette.tsx");

  return { default: Palette };
});

const NewIssue = lazy(async () => {
  const { NewIssue: Drawer } = await loadNewIssue();

  return { default: Drawer };
});

/**
 * Workspace search for the shell inside it: a `Dialog.Trigger` anywhere in
 * `children` opens the one palette, as do the shortcuts, and search opens the
 * New issue drawer when asked for it. Show a trigger only where
 * `useSearchSupport` allows.
 */
export function WorkspaceSearch({
  children,
}: {
  readonly children: ReactNode;
}) {
  const identity = useIdentity();

  const { open, onOpenChange, restoreFocus } =
    useSearchModal(useSearchSupport());

  // The project search names, or empty; null once the drawer has gone.
  const [newIssue, setNewIssue] = useState<string | null>();

  // Leaving the page takes the drawer away, whether or not it has come.
  useOnLeave(() => {
    setNewIssue((project) => (project === undefined ? project : null));
  });

  // Search is open again before the drawer came, so the person has gone on.
  if (open && typeof newIssue === "string") setNewIssue(null);

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      {children}
      {open ? (
        <Suspense fallback={null}>
          <SearchPalette
            identity={identity}
            onClose={() => {
              onOpenChange(false);
            }}
            onNewIssue={setNewIssue}
            restoreFocus={restoreFocus}
          />
        </Suspense>
      ) : null}
      {newIssue === undefined ? null : (
        <Suspense fallback={null}>
          <NewIssue
            identity={identity}
            project={newIssue}
            onClosed={() => {
              setNewIssue(null);
            }}
          />
        </Suspense>
      )}
    </Dialog.Root>
  );
}
